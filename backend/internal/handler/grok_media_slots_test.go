//go:build unit

package handler

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Wei-Shaw/sub2api/internal/config"
	middleware2 "github.com/Wei-Shaw/sub2api/internal/server/middleware"
	"github.com/Wei-Shaw/sub2api/internal/service"
	"github.com/Wei-Shaw/sub2api/internal/testutil"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
)

type grokMediaSlotsCache struct {
	testutil.StubConcurrencyCache
	mu                                             sync.Mutex
	accounts                                       map[string]int64
	users                                          map[string]int64
	acquired, released, userAcquired, userReleased int
	waiting, denied                                int
	full                                           bool
	queueFull                                      bool
	onWait                                         func()
	duplicateRelease                               bool
	peak                                           int
}

func (s *grokMediaSlotsCache) AcquireAccountSlot(_ context.Context, id int64, _ int, request string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.full || s.denied > 0 {
		if s.denied > 0 {
			s.denied--
		}
		return false, nil
	}
	s.accounts[request] = id
	s.acquired++
	if len(s.accounts) > s.peak {
		s.peak = len(s.accounts)
	}
	return true, nil
}

func (s *grokMediaSlotsCache) ReleaseAccountSlot(_ context.Context, _ int64, request string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.accounts[request]; !ok {
		s.duplicateRelease = true
	}
	delete(s.accounts, request)
	s.released++
	return nil
}

func (s *grokMediaSlotsCache) AcquireUserSlot(_ context.Context, id int64, _ int, request string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.users[request] = id
	s.userAcquired++
	return true, nil
}

func (s *grokMediaSlotsCache) ReleaseUserSlot(_ context.Context, _ int64, request string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.users[request]; !ok {
		s.duplicateRelease = true
	}
	delete(s.users, request)
	s.userReleased++
	return nil
}

func (s *grokMediaSlotsCache) IncrementAccountWaitCount(context.Context, int64, int) (bool, error) {
	s.mu.Lock()
	if s.queueFull {
		s.mu.Unlock()
		return false, nil
	}
	s.waiting++
	onWait := s.onWait
	s.mu.Unlock()
	if onWait != nil {
		onWait()
	}
	return true, nil
}

func (s *grokMediaSlotsCache) DecrementAccountWaitCount(context.Context, int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.waiting--
	return nil
}

func (s *grokMediaSlotsCache) assertReleased(t *testing.T) {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	require.Empty(t, s.accounts)
	require.Empty(t, s.users)
	require.Equal(t, s.acquired, s.released)
	require.Equal(t, s.userAcquired, s.userReleased)
	require.False(t, s.duplicateRelease)
	require.Zero(t, s.waiting)
}

type grokMediaSlotBindings struct {
	testutil.StubGatewayCache
	owner      int64
	writes     int
	key        string
	billed     map[string]bool
	pending    map[string][]byte
	jobs       map[string]service.APIMartSettlementJob
	queueErr   error
	pendingErr error
	claimErr   error
	releaseErr error
	releases   int
}

type grokMediaBindingsWithoutAPIMartQueue struct {
	testutil.StubGatewayCache
}

func (s *grokMediaSlotBindings) SaveAPIMartSettlement(ctx context.Context, j service.APIMartSettlementJob, _ time.Time) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if s.queueErr != nil {
		return s.queueErr
	}
	if s.jobs == nil {
		s.jobs = map[string]service.APIMartSettlementJob{}
	}
	s.jobs[j.ID()] = j
	return nil
}
func (s *grokMediaSlotBindings) TakeDueAPIMartSettlements(context.Context, time.Time, int, time.Duration) ([]service.APIMartSettlementJob, error) {
	return nil, nil
}
func (s *grokMediaSlotBindings) FinishAPIMartSettlement(_ context.Context, id string) error {
	delete(s.jobs, id)
	return nil
}

func (s *grokMediaSlotBindings) SetGrokVideoPendingBilling(_ context.Context, key string, body []byte, _ time.Duration) error {
	if s.pending == nil {
		s.pending = make(map[string][]byte)
	}
	s.pending[key] = append([]byte(nil), body...)
	return nil
}
func (s *grokMediaSlotBindings) GetGrokVideoPendingBilling(_ context.Context, key string) ([]byte, error) {
	return s.pending[key], s.pendingErr
}

func (s *grokMediaSlotBindings) GetSessionAccountID(_ context.Context, groupID int64, key string) (int64, error) {
	if groupID != 24 || key != s.key {
		return 0, service.ErrStickySessionNotFound
	}
	return s.owner, nil
}
func (s *grokMediaSlotBindings) SetSessionAccountID(_ context.Context, _ int64, key string, owner int64, _ time.Duration) error {
	s.key, s.owner = key, owner
	s.writes++
	return nil
}
func (s *grokMediaSlotBindings) RefreshSessionTTL(context.Context, int64, string, time.Duration) error {
	s.writes++
	return nil
}
func (s *grokMediaSlotBindings) DeleteSessionAccountID(context.Context, int64, string) error {
	s.writes++
	return nil
}

func (s *grokMediaSlotBindings) ClaimGrokVideoBilled(_ context.Context, key string, _ time.Duration) (bool, error) {
	if s.claimErr != nil {
		return false, s.claimErr
	}
	if s.billed == nil {
		s.billed = make(map[string]bool)
	}
	if s.billed[key] {
		return false, nil
	}
	s.billed[key] = true
	return true, nil
}

func (s *grokMediaSlotBindings) ReleaseGrokVideoBilled(ctx context.Context, key string) error {
	s.releases++
	if err := ctx.Err(); err != nil {
		return err
	}
	if s.releaseErr != nil {
		return s.releaseErr
	}
	delete(s.billed, key)
	return nil
}

type grokMediaSlotRepo struct {
	openAIImagesFailoverAccountRepo
	mismatch bool
}

func (r grokMediaSlotRepo) GetByID(ctx context.Context, id int64) (*service.Account, error) {
	if r.mismatch {
		return r.openAIImagesFailoverAccountRepo.GetByID(ctx, 2)
	}
	return r.openAIImagesFailoverAccountRepo.GetByID(ctx, id)
}

type grokMediaSlotUpstream struct {
	service.HTTPUpstream
	call  func(*http.Request, int64) (*http.Response, error)
	calls int
}

func (u *grokMediaSlotUpstream) Do(req *http.Request, _ string, id int64, _ int) (*http.Response, error) {
	u.calls++
	return u.call(req, id)
}

type grokMediaSlotProber func(context.Context, int64) (bool, string, error)

func (p grokMediaSlotProber) ProbeMediaEligibility(ctx context.Context, id int64) (bool, string, error) {
	return p(ctx, id)
}

func newGrokMediaSlotHandler(t *testing.T, oauth, mismatch bool, platforms ...string) (*OpenAIGatewayHandler, *grokMediaSlotsCache, *grokMediaSlotBindings, *grokMediaSlotUpstream) {
	return newGrokMediaSlotHandlerWithBilling(t, nil, oauth, mismatch, platforms...)
}

func newGrokMediaSlotHandlerWithBilling(t *testing.T, money service.UsageBillingRepository, oauth, mismatch bool, platforms ...string) (*OpenAIGatewayHandler, *grokMediaSlotsCache, *grokMediaSlotBindings, *grokMediaSlotUpstream) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	accounts := make([]service.Account, 3)
	for i := range accounts {
		accounts[i] = service.Account{ID: int64(i + 1), Platform: service.PlatformGrok, Type: service.AccountTypeAPIKey,
			Status: service.StatusActive, Schedulable: true, Concurrency: 50, Priority: i,
			GroupIDs: []int64{24}, Credentials: map[string]any{"api_key": "test-key", "access_token": "test-token"}}
		if len(platforms) > 0 {
			accounts[i].Platform = platforms[0]
			accounts[i].Credentials["base_url"] = "https://ark.cn-beijing.volces.com/api/v3"
			accounts[i].Credentials["openai_capabilities"] = []string{"seedance"}
			if len(platforms) > 1 && platforms[1] == "seedance-newtoken" {
				accounts[i].Credentials["base_url"] = service.SeedanceNewTokenBaseURL
				accounts[i].Credentials["model_mapping"] = map[string]any{
					"seedance-2-0": "doubao-seedance-2-0-260128", "seedance-2-0-fast": "doubao-seedance-2-0-fast-260128",
					"seedance-2-0-mini": "doubao-seedance-2-0-mini-260615", "seedance-2-5": "doubao-seedance-2-5-260628",
					"seedance-2-5-flash": "doubao-seedance-2-5-flash-261115",
				}
			}
			if len(platforms) > 1 && platforms[1] == "muse" {
				accounts[i].Credentials["base_url"] = "https://token.secure-skill.com"
				accounts[i].Credentials["openai_capabilities"] = []string{"muse"}
				accounts[i].Credentials["model_mapping"] = map[string]any{"public-muse": "muse-video"}
			}
			if len(platforms) > 1 && platforms[1] == "magi" {
				accounts[i].Credentials["base_url"] = "https://token.secure-skill.com"
				accounts[i].Credentials["openai_capabilities"] = []string{"magi"}
				accounts[i].Credentials["model_mapping"] = map[string]any{"public-magi": "magi-2"}
			}
			if len(platforms) > 1 && platforms[1] == "xingapi" {
				accounts[i].Credentials["base_url"] = "https://xingapi.top"
				accounts[i].Credentials["openai_capabilities"] = []string{"xingapi"}
				accounts[i].Credentials["model_mapping"] = map[string]any{"happywan": "happywan"}
			}
			if len(platforms) > 1 && platforms[1] == "happywan-newtoken" {
				accounts[i].Credentials["base_url"] = "https://api.newtoken.club"
				accounts[i].Credentials["openai_capabilities"] = []string{"happywan"}
				accounts[i].Credentials["upstream_adapter"] = service.HappyWanAdapterNewToken
				accounts[i].Credentials["model_mapping"] = map[string]any{"happywan": "happywan", "happywan-prime": "happywan-prime"}
			}
			if len(platforms) > 1 && platforms[1] == "apimart" {
				accounts[i].Credentials["base_url"] = "https://api.apimart.ai"
				accounts[i].Credentials["openai_capabilities"] = []string{"apimart_images", "apimart_suno", "apimart_tts"}
			}
		}
		if oauth {
			accounts[i].Type = service.AccountTypeOAuth
			accounts[i].Credentials["refresh_token"] = "test-refresh"
			accounts[i].Credentials["expires_at"] = time.Now().Add(7 * 24 * time.Hour).UTC().Format(time.RFC3339)
		}
	}
	slots := &grokMediaSlotsCache{accounts: map[string]int64{}, users: map[string]int64{}}
	concurrency := service.NewConcurrencyService(slots)
	bindings := &grokMediaSlotBindings{owner: 1}
	upstream := &grokMediaSlotUpstream{call: func(*http.Request, int64) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}},
			Body: io.NopCloser(strings.NewReader(`{"request_id":"task","status":"pending"}`))}, nil
	}}
	cfg := &config.Config{RunMode: config.RunModeSimple}
	if money != nil {
		cfg.RunMode = config.RunModeStandard
	}
	cfg.Gateway.Scheduling.StickySessionWaitTimeout = 20 * time.Millisecond
	cfg.Gateway.Scheduling.StickySessionMaxWaiting = 3
	cfg.Gateway.OpenAIScheduler.StickyEscapeEnabled = true
	repo := grokMediaSlotRepo{openAIImagesFailoverAccountRepo: openAIImagesFailoverAccountRepo{accounts: accounts}, mismatch: mismatch}
	provider := service.NewGrokTokenProvider(repo, nil)
	if oauth {
		_, err := provider.GetAccessToken(context.Background(), &accounts[1])
		require.NoError(t, err)
	}
	var mediaBilling *service.BillingService
	var mediaResolver *service.ModelPricingResolver
	if len(platforms) > 0 {
		mediaBilling = service.NewBillingService(cfg, nil)
		mediaResolver = service.NewModelPricingResolver(nil, mediaBilling)
	}
	var gatewayCache service.GatewayCache = bindings
	if len(platforms) > 1 && platforms[1] == "apimart-no-queue" {
		gatewayCache = &grokMediaBindingsWithoutAPIMartQueue{}
	}
	gateway := service.NewOpenAIGatewayService(repo, nil, money, nil, nil, nil, gatewayCache, cfg, nil, concurrency, mediaBilling, nil, nil, upstream, &service.DeferredService{}, nil, provider, mediaResolver, nil, nil, nil, nil)
	groupID := int64(24)
	if len(platforms) < 2 || platforms[1] != "apimart-no-queue" {
		require.NoError(t, gateway.BindGrokMediaVideoRequestAccount(context.Background(), &groupID, "task", 10, 20, 1))
	}
	bindings.writes = 0
	billing := service.NewBillingCacheService(nil, nil, nil, nil, nil, nil, cfg, nil)
	t.Cleanup(billing.Stop)
	handler := NewOpenAIGatewayHandler(gateway, concurrency, billing, service.NewAPIKeyService(nil, nil, nil, nil, nil, nil, cfg), nil, nil, nil, nil, cfg)
	return handler, slots, bindings, upstream
}

func grokMediaSlotContext(ctx context.Context, generation bool) (*gin.Context, *httptest.ResponseRecorder) {
	groupID := int64(24)
	method, path, body := http.MethodGet, "/v1/videos/task", ""
	if generation {
		method, path, body = http.MethodPost, "/v1/videos/generations", `{"model":"grok-imagine-video","prompt":"test","duration":6}`
	}
	req := httptest.NewRequest(method, path, strings.NewReader(body)).WithContext(ctx)
	req.Header.Set("Content-Type", "application/json")
	if !generation {
		req.Header.Set("session-id", "unrelated-client-session")
	}
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	c.Request = req
	c.Params = gin.Params{{Key: "request_id", Value: "task"}}
	c.Set(string(middleware2.ContextKeyAPIKey), &service.APIKey{ID: 20, UserID: 10, GroupID: &groupID,
		Group: &service.Group{ID: groupID, Platform: service.PlatformGrok, AllowImageGeneration: true}, User: &service.User{ID: 10}})
	c.Set(string(middleware2.ContextKeyUser), middleware2.AuthSubject{UserID: 10, Concurrency: 5})
	return c, w
}

func TestGrokMediaLookupSlotLifecycle(t *testing.T) {
	for _, scenario := range []string{"normal", "mismatch acquired", "mismatch wait", "full", "queue full", "cancel while waiting", "wait then acquired", "upstream error", "cancel", "panic"} {
		t.Run(scenario, func(t *testing.T) {
			h, slots, bindings, upstream := newGrokMediaSlotHandler(t, false, strings.HasPrefix(scenario, "mismatch"))
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			if scenario == "full" || scenario == "mismatch wait" || scenario == "queue full" || scenario == "cancel while waiting" {
				slots.full = true
			}
			if scenario == "queue full" {
				slots.queueFull = true
			}
			if scenario == "cancel while waiting" {
				slots.onWait = cancel
			}
			if scenario == "wait then acquired" {
				slots.denied = 1
			}
			original := upstream.call
			upstream.call = func(req *http.Request, id int64) (*http.Response, error) {
				require.Equal(t, int64(1), id)
				switch scenario {
				case "upstream error":
					return nil, errors.New("upstream unavailable")
				case "cancel":
					cancel()
					return nil, context.Canceled
				case "panic":
					panic("test upstream panic")
				}
				return original(req, id)
			}
			for range 20 {
				c, w := grokMediaSlotContext(ctx, false)
				h.GrokVideoStatus(c)
				slots.assertReleased(t)
				if strings.HasPrefix(scenario, "mismatch") {
					require.Equal(t, 404, w.Code)
				}
				if scenario == "normal" || scenario == "wait then acquired" {
					require.Equal(t, 200, w.Code)
				}
				if scenario == "full" || scenario == "queue full" {
					require.Equal(t, http.StatusTooManyRequests, w.Code)
				}
			}
			require.Zero(t, bindings.writes, "lookups must preserve owner and TTL")
			if scenario == "mismatch acquired" {
				require.Equal(t, 20, slots.released)
			}
			if slots.full {
				require.Zero(t, slots.released)
				require.Zero(t, upstream.calls)
			}
			if scenario == "full" || strings.HasPrefix(scenario, "mismatch") {
				require.Zero(t, upstream.calls)
			}
			switch scenario {
			case "normal", "wait then acquired", "upstream error", "panic":
				require.Equal(t, 20, upstream.calls)
				require.Equal(t, 20, slots.released)
			case "cancel":
				require.Equal(t, 1, upstream.calls)
				require.Equal(t, 1, slots.released)
			}
		})
	}
}

func TestGrokMediaEligibilityReleasesBeforeSwitch(t *testing.T) {
	for _, scenario := range []string{"switch", "exhausted", "cancel during probe"} {
		t.Run(scenario, func(t *testing.T) {
			h, slots, _, upstream := newGrokMediaSlotHandler(t, true, false)
			h.maxAccountSwitches = 1
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			probes := 0
			h.grokMediaEligibilityProber = grokMediaSlotProber(func(context.Context, int64) (bool, string, error) {
				probes++
				if scenario == "cancel during probe" {
					cancel()
					require.Eventually(t, func() bool { slots.mu.Lock(); defer slots.mu.Unlock(); return len(slots.accounts) == 0 }, time.Second, time.Millisecond)
				}
				if scenario == "switch" && probes == 2 {
					return true, "eligible", nil
				}
				return false, "billing_unobserved", errors.New("probe failed")
			})
			c, w := grokMediaSlotContext(ctx, true)
			h.GrokVideoGeneration(c)
			slots.assertReleased(t)
			require.Equal(t, 1, slots.peak, "rejected attempts must release before the next selection")
			if scenario == "switch" {
				events, _ := c.Get(service.OpsUpstreamErrorsKey)
				detail, err := json.Marshal(events)
				require.NoError(t, err)
				require.Equal(t, 200, w.Code, "body=%s probes=%d upstream=%d events=%s", w.Body.String(), probes, upstream.calls, detail)
				require.Equal(t, 1, upstream.calls)
			}
			if scenario == "exhausted" {
				require.Equal(t, 503, w.Code)
				require.Equal(t, 2, slots.released)
				require.Zero(t, upstream.calls)
			}
		})
	}
}

func TestGrokMediaVideoLookupOwnerIsolation(t *testing.T) {
	for _, other := range []string{"user", "api key", "group", "task"} {
		t.Run(other, func(t *testing.T) {
			h, slots, bindings, upstream := newGrokMediaSlotHandler(t, false, false)
			c, w := grokMediaSlotContext(context.Background(), false)
			key, ok := middleware2.GetAPIKeyFromContext(c)
			require.True(t, ok)
			switch other {
			case "user":
				c.Set(string(middleware2.ContextKeyUser), middleware2.AuthSubject{UserID: 11, Concurrency: 5})
			case "api key":
				key.ID = 21
			case "group":
				groupID := int64(25)
				key.GroupID = &groupID
			case "task":
				c.Params = gin.Params{{Key: "request_id", Value: "other-task"}}
			}
			h.GrokVideoStatus(c)
			require.Equal(t, http.StatusNotFound, w.Code)
			slots.assertReleased(t)
			require.Zero(t, slots.acquired)
			require.Zero(t, upstream.calls)
			require.Zero(t, bindings.writes)
		})
	}
}

func TestGrokMediaVideoCompletionStillClaimsBillingOnce(t *testing.T) {
	h, _, bindings, _ := newGrokMediaSlotHandler(t, false, false)
	require.NoError(t, h.gatewayService.StoreGrokVideoPendingBilling(context.Background(), "task", 10, 20, service.GrokVideoPendingBilling{Model: "grok-imagine-video", VideoDurationSeconds: 6}))
	c, _ := grokMediaSlotContext(context.Background(), false)
	key, ok := middleware2.GetAPIKeyFromContext(c)
	require.True(t, ok)
	subject := middleware2.AuthSubject{UserID: 10, Concurrency: 5}
	result := &service.OpenAIForwardResult{ResponseID: "task", Model: "grok-imagine-video",
		VideoCount: 1, VideoDurationSeconds: 6}
	for i := range 20 {
		bill := prepareGrokVideoCompletionBilling(c.Request.Context(), h, zap.NewNop(), key, subject, "task", result)
		if i == 0 {
			require.NotNil(t, bill)
			require.Equal(t, service.StableGrokVideoBillingRequestID("task"), bill.RequestID)
		} else {
			require.Nil(t, bill)
		}
	}
	require.Len(t, bindings.billed, 1)
}
