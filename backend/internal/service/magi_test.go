//go:build unit

package service

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"testing"

	"github.com/Wei-Shaw/sub2api/internal/config"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"github.com/tidwall/gjson"
)

func magiTestAccount(upstream string) *Account {
	if upstream == "" {
		upstream = "magi-2"
	}
	return &Account{ID: 11, Platform: PlatformOpenAI, Type: AccountTypeAPIKey, Credentials: map[string]any{
		"api_key": "synthetic-magi-key", "base_url": "https://token.secure-skill.com/v1",
		"openai_capabilities": []string{"magi"}, "model_mapping": map[string]any{"public-magi": upstream},
	}}
}

func TestMagiNativeRequestValidation(t *testing.T) {
	// Text-to-video & duration/ratio aliases
	for _, body := range []string{
		`{"model":"magi-2","prompt":"aerial highway","resolution":"1080p","duration":5,"ratio":"16:9"}`,
		`{"model":"magi-2-times","prompt":"aerial highway","resolution":"1080P","seconds":"30","aspect_ratio":"21:9"}`,
		`{"model":"magi-2","prompt":"start to end","resolution":"1080p","duration":10,"ratio":"9:16","first_frame_url":"https://example.com/start.jpg"}`,
		`{"model":"magi-2","prompt":"start to end","resolution":"1080p","duration":10,"ratio":"1:1","first_frame_url":"https://example.com/start.jpg","last_frame_url":"https://example.com/end.jpg"}`,
		`{"model":"magi-2","prompt":"refs","resolution":"1080p","duration":8,"ratio":"4:3","image_urls":["https://example.com/1.jpg"],"video_urls":["https://example.com/1.mp4"],"audio_urls":["https://example.com/1.mp3"]}`,
	} {
		info, err := ParseMagiRequest([]byte(body))
		require.NoError(t, err, body)
		require.Equal(t, "1080p", info.Resolution)
		require.GreaterOrEqual(t, info.DurationSeconds, 5)
		require.LessOrEqual(t, info.DurationSeconds, 30)
	}

	// Max multimodal references: 10 images + 5 videos + 5 audios = 20
	media := []map[string]string{}
	for i := 1; i <= 10; i++ {
		media = append(media, map[string]string{"type": "reference_image", "url": fmt.Sprintf("https://example.com/i-%d.jpg", i)})
	}
	for i := 1; i <= 5; i++ {
		media = append(media, map[string]string{"type": "reference_video", "url": fmt.Sprintf("https://example.com/v-%d.mp4", i)})
	}
	for i := 1; i <= 5; i++ {
		media = append(media, map[string]string{"type": "reference_audio", "url": fmt.Sprintf("https://example.com/a-%d.mp3", i)})
	}
	rawMax, _ := json.Marshal(map[string]any{"model": "magi-2", "prompt": "all refs", "resolution": "1080p", "duration": 6, "ratio": "3:4", "media": media})
	info, err := ParseMagiRequest(rawMax)
	require.NoError(t, err)
	require.Len(t, info.InputImageURLs, 10)
	require.True(t, info.HasReferenceVideo)

	// Exceeding limits (11 images / 6 videos / 6 audios)
	overImg := append(append([]map[string]string(nil), media...), map[string]string{"type": "reference_image", "url": "https://example.com/i-11.jpg"})
	rawOver, _ := json.Marshal(map[string]any{"model": "magi-2", "prompt": "over", "resolution": "1080p", "duration": 6, "ratio": "16:9", "media": overImg})
	_, err = ParseMagiRequest(rawOver)
	require.ErrorContains(t, err, "at most 10")

	invalid := []string{
		`[]`,
		`{}`,
		`{"model":"magi-2","prompt":" ","resolution":"1080p","duration":5,"ratio":"16:9"}`,
		`{"model":"magi-2","prompt":"waves","duration":5,"ratio":"16:9"}`,
		`{"model":"magi-2","prompt":"waves","resolution":"720p","duration":5,"ratio":"16:9"}`,
		`{"model":"magi-2","prompt":"waves","resolution":"1080p","ratio":"16:9"}`,
		`{"model":"magi-2","prompt":"waves","resolution":"1080p","duration":4,"ratio":"16:9"}`,
		`{"model":"magi-2","prompt":"waves","resolution":"1080p","duration":31,"ratio":"16:9"}`,
		`{"model":"magi-2","prompt":"waves","resolution":"1080p","duration":5.5,"ratio":"16:9"}`,
		`{"model":"magi-2","prompt":"waves","resolution":"1080p","duration":"5s","ratio":"16:9"}`,
		`{"model":"magi-2","prompt":"waves","resolution":"1080p","duration":5}`,
		`{"model":"magi-2","prompt":"waves","resolution":"1080p","duration":5,"ratio":"adaptive"}`,
		`{"model":"magi-2","prompt":"waves","resolution":"1080p","duration":5,"ratio":"16:9","stream":true}`,
		`{"model":"magi-2","prompt":"waves","resolution":"1080p","duration":5,"ratio":"16:9","last_frame_url":"https://example.com/end.jpg"}`,
		`{"model":"magi-2","prompt":"waves","resolution":"1080p","duration":5,"ratio":"16:9","first_frame_url":"https://example.com/start.jpg","media":[{"type":"reference_image","url":"https://example.com/ref.jpg"}]}`,
		`{"model":"magi-2","prompt":"waves","resolution":"1080p","duration":5,"ratio":"16:9","media":[{"type":"reference_image","url":"data:image/png;base64,AAAA"}]}`,
		`{"model":"magi-2","prompt":"waves","resolution":"1080p","duration":5,"ratio":"16:9","media":[{"type":"reference_image","url":"asset://abc"}]}`,
		`{"model":"magi-2","prompt":"waves","resolution":"1080p","duration":5,"ratio":"16:9","media":[{"type":"unknown_type","url":"https://example.com/a.jpg"}]}`,
		`{"model":"magi-2","prompt":"waves","resolution":"1080p","duration":5,"ratio":"16:9","media":[{"type":"reference_image","url":"https://example.com/a.jpg"}],"image_urls":["https://example.com/b.jpg"]}`,
	}
	for _, body := range invalid {
		_, err := ParseMagiRequest([]byte(body))
		require.Error(t, err, body)
	}
}

func TestMagiForwardMapsModelAndBuffersEmptyCompletedURL(t *testing.T) {
	body := []byte(`{"model":"public-magi","prompt":"waves","duration":8,"resolution":"1080p","ratio":"16:9"}`)
	upstream := &grokMediaContentUpstreamStub{response: grokMediaContentStatusResponse(`{"id":"task-m","task_id":"task-m","status":"queued"}`)}
	svc := &OpenAIGatewayService{httpUpstream: upstream}
	c, w := grokMediaContentTestContext(http.MethodPost, "/v1/videos", nil)
	result, err := svc.ForwardMagi(context.Background(), c, magiTestAccount("magi-2-times"), MagiEndpointCreate, "", body)
	require.NoError(t, err)
	require.Empty(t, w.Body.String())
	require.Equal(t, "magi:task-m", result.ResponseID)
	require.Equal(t, 8, result.VideoDurationSeconds)
	require.Equal(t, "1080p", result.VideoResolution)
	require.Equal(t, "https://token.secure-skill.com/v1/videos", upstream.request.URL.String())
	require.Equal(t, "Bearer synthetic-magi-key", upstream.request.Header.Get("Authorization"))
	forwarded, err := io.ReadAll(upstream.request.Body)
	require.NoError(t, err)
	require.Equal(t, "magi-2-times", gjson.GetBytes(forwarded, "model").String())

	// Completed status without URL must stay in_progress and not trigger settlement.
	svc.httpUpstream = &grokMediaContentUpstreamStub{response: grokMediaContentStatusResponse(`{"id":"task-m","status":"completed","progress":100}`)}
	c, _ = grokMediaContentTestContext(http.MethodGet, "/v1/videos/task-m", nil)
	statusRes, err := svc.ForwardMagi(context.Background(), c, magiTestAccount("magi-2-times"), MagiEndpointStatus, "magi:task-m", nil)
	require.NoError(t, err)
	require.Zero(t, statusRes.VideoCount)
	require.Equal(t, "in_progress", gjson.GetBytes(statusRes.SeedanceResponseBody, "status").String())
	require.Nil(t, MergeMagiCompletion(statusRes, &GrokVideoPendingBilling{Model: "public-magi", VideoDurationSeconds: 8, VideoResolution: "1080p"}, "magi:task-m"))

	// Completed status with URL settles submitted duration.
	svc.httpUpstream = &grokMediaContentUpstreamStub{response: grokMediaContentStatusResponse(`{"id":"task-m","status":"completed","progress":100,"video_url":"https://source.openclaw-token.shop/uploads/out.mp4"}`)}
	c, _ = grokMediaContentTestContext(http.MethodGet, "/v1/videos/task-m", nil)
	doneRes, err := svc.ForwardMagi(context.Background(), c, magiTestAccount("magi-2-times"), MagiEndpointStatus, "magi:task-m", nil)
	require.NoError(t, err)
	require.Equal(t, 1, doneRes.VideoCount)
	merged := MergeMagiCompletion(doneRes, &GrokVideoPendingBilling{Model: "public-magi", VideoDurationSeconds: 8, VideoResolution: "1080p"}, "magi:task-m")
	require.NotNil(t, merged)
	require.Equal(t, float64(8), merged.VideoActualDurationSeconds)
	require.Equal(t, "1080p", merged.VideoResolution)
}

func TestMagiPrepaymentFreezesSubmittedPriceAnd1080pTier(t *testing.T) {
	price := 0.25
	gid := int64(7)
	billing := NewBillingService(&config.Config{}, nil)
	repo := &doneBotPrepaidStub{}
	svc := &OpenAIGatewayService{billingService: billing, resolver: NewModelPricingResolver(nil, billing), usageBillingRepo: repo}
	key := &APIKey{ID: 2, UserID: 1, User: &User{ID: 1}, GroupID: &gid, Group: &Group{ID: gid, RateMultiplier: 1, ModelPricing: []ChannelModelPricing{
		{Models: []string{"magi-2"}, BillingMode: BillingModeVideo, Intervals: []PricingInterval{{TierLabel: "1080p", PerRequestPrice: &price}}},
	}}}
	ctx := WithDoneBotMediaReceipt(context.Background(), uuid.NewString())
	require.NoError(t, svc.PrepayDoneBotMagi(ctx, key, magiTestAccount("magi-2"), "magi-2", GrokMediaRequestInfo{DurationSeconds: 6, Resolution: "1080p"}))
	require.InDelta(t, 1.5, repo.p.Amount, 1e-8)
	require.Equal(t, "submitted", repo.p.Snapshot.VideoBilling)
	require.Equal(t, "1080p", repo.p.Snapshot.Tier)

	_, ok := svc.MagiInflightCost(ctx, key, "magi-2", GrokMediaRequestInfo{DurationSeconds: 6, Resolution: "720p"})
	require.False(t, ok)
	for _, seconds := range []int{4, 5, 30, 31} {
		info := GrokMediaRequestInfo{DurationSeconds: seconds, Resolution: "1080p"}
		_, ok := svc.MagiInflightCost(ctx, key, "magi-2", info)
		err := svc.PrepayDoneBotMagi(ctx, key, magiTestAccount("magi-2"), "magi-2", info)
		if seconds == 5 || seconds == 30 {
			require.True(t, ok)
			require.NoError(t, err)
		} else {
			require.False(t, ok)
			require.ErrorIs(t, err, ErrDoneBotMediaInvalid)
		}
	}
}

func TestMagiModelAliasesDoNotClaimOtherVideoModels(t *testing.T) {
	a := magiTestAccount("magi-2")
	require.True(t, a.SupportsMagiModel("public-magi"))
	require.False(t, a.SupportsMagiModel("muse-video"))
	a.Credentials["openai_capabilities"] = []string{"magi", "muse", "seedance"}
	a.Credentials["model_mapping"] = map[string]any{
		"public-magi":       "magi-2",
		"public-magi-times": "magi-2-times",
		"public-muse":       "muse-video",
		"public-seedance":   "doubao-seedance-2-5-260628",
	}
	require.True(t, a.SupportsMagiModel("public-magi"))
	require.True(t, a.SupportsMagiModel("public-magi-times"))
	require.False(t, a.SupportsMagiModel("public-muse"))
	require.False(t, a.SupportsMagiModel("public-seedance"))
}

func TestMagiUnifiedMediaConversionAndPricing(t *testing.T) {
	// Text, reference (image+video+audio), first_frame, first_last_frame
	for _, tc := range []struct {
		name string
		body string
		want func(t *testing.T, native []byte)
	}{
		{
			name: "text",
			body: `{"protocol":"donebot.media.v1","model":"magi-2","mode":"text","prompt":"sunrise","duration":6,"resolution":"1080p","aspect_ratio":"16:9","output_format":"mp4"}`,
			want: func(t *testing.T, native []byte) {
				require.Equal(t, "1080p", gjson.GetBytes(native, "resolution").String())
				require.Equal(t, "16:9", gjson.GetBytes(native, "ratio").String())
				require.False(t, gjson.GetBytes(native, "output_format").Exists())
				require.False(t, gjson.GetBytes(native, "media").Exists())
			},
		},
		{
			name: "reference_multimodal",
			body: `{"protocol":"donebot.media.v1","model":"magi-2","mode":"reference","prompt":"follow motion","duration":10,"resolution":"1080p","aspect_ratio":"9:16","references":[{"type":"image","role":"reference","url":"https://assets.invalid/1.jpg"},{"type":"video","role":"reference","url":"https://assets.invalid/1.mp4"},{"type":"audio","role":"reference","url":"https://assets.invalid/1.mp3"}]}`,
			want: func(t *testing.T, native []byte) {
				require.Equal(t, "reference_image", gjson.GetBytes(native, "media.0.type").String())
				require.Equal(t, "reference_video", gjson.GetBytes(native, "media.1.type").String())
				require.Equal(t, "reference_audio", gjson.GetBytes(native, "media.2.type").String())
				_, err := ParseMagiRequest(native)
				require.NoError(t, err)
			},
		},
		{
			name: "first_frame",
			body: `{"protocol":"donebot.media.v1","model":"magi-2","mode":"first_frame","prompt":"start","duration":5,"resolution":"1080p","aspect_ratio":"16:9","references":[{"type":"image","role":"first_frame","url":"https://assets.invalid/start.jpg"}]}`,
			want: func(t *testing.T, native []byte) {
				require.Equal(t, "https://assets.invalid/start.jpg", gjson.GetBytes(native, "first_frame_url").String())
				require.False(t, gjson.GetBytes(native, "last_frame_url").Exists())
				require.False(t, gjson.GetBytes(native, "media").Exists())
				_, err := ParseMagiRequest(native)
				require.NoError(t, err)
			},
		},
		{
			name: "first_last_frame",
			body: `{"protocol":"donebot.media.v1","model":"magi-2","mode":"first_last_frame","prompt":"transition","duration":8,"resolution":"1080p","aspect_ratio":"21:9","references":[{"type":"image","role":"first_frame","url":"https://assets.invalid/start.jpg"},{"type":"image","role":"last_frame","url":"https://assets.invalid/end.jpg"}]}`,
			want: func(t *testing.T, native []byte) {
				require.Equal(t, "https://assets.invalid/start.jpg", gjson.GetBytes(native, "first_frame_url").String())
				require.Equal(t, "https://assets.invalid/end.jpg", gjson.GetBytes(native, "last_frame_url").String())
				_, err := ParseMagiRequest(native)
				require.NoError(t, err)
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			native, path, err := ConvertUnifiedMedia([]byte(tc.body), "video", "magi-2")
			require.NoError(t, err)
			require.Empty(t, path)
			tc.want(t, native)
		})
	}

	// Reject unsupported modes/resolutions/ratios/formats
	for _, bad := range []string{
		`{"protocol":"donebot.media.v1","model":"magi-2","mode":"edit","prompt":"x","duration":6,"resolution":"1080p","aspect_ratio":"16:9","references":[{"type":"video","role":"reference","url":"https://assets.invalid/1.mp4"}]}`,
		`{"protocol":"donebot.media.v1","model":"magi-2","mode":"extend","prompt":"x","duration":6,"resolution":"1080p","aspect_ratio":"16:9","references":[{"type":"video","role":"reference","url":"https://assets.invalid/1.mp4"}]}`,
		`{"protocol":"donebot.media.v1","model":"magi-2","mode":"text","prompt":"x","duration":6,"resolution":"720p","aspect_ratio":"16:9"}`,
		`{"protocol":"donebot.media.v1","model":"magi-2","mode":"text","prompt":"x","duration":6,"resolution":"1080p","aspect_ratio":"adaptive"}`,
		`{"protocol":"donebot.media.v1","model":"magi-2","mode":"text","prompt":"x","duration":6,"resolution":"1080p","aspect_ratio":"16:9","output_format":"mov"}`,
	} {
		_, _, err := ConvertUnifiedMedia([]byte(bad), "video", "magi-2")
		require.Error(t, err, bad)
	}

	// Admin pricing & catalog export
	s, a := doneBotCatalogFixture()
	a.candidates[PlatformOpenAI] = []string{"magi-2"}
	account := &Account{Status: StatusActive, Schedulable: true, GroupIDs: []int64{7}, Platform: PlatformOpenAI, Type: AccountTypeAPIKey, Credentials: map[string]any{
		"base_url": "https://token.secure-skill.com", "api_key": "synthetic", "openai_capabilities": []string{"magi"},
		"model_mapping": map[string]any{"magi-2": "magi-2"},
	}}
	s.accounts = doneBotCatalogAccountsStub{accounts: []Account{*account}}
	s.channels = doneBotCatalogChannelsStub{}
	rows, err := s.catalog(context.Background(), a.group)
	require.NoError(t, err)
	require.Len(t, rows, 1)
	require.Equal(t, "flat_submitted", rows[0].VideoBilling)
	require.Equal(t, []string{"1080p"}, rows[0].VideoResolutions)

	var in DoneBotPricingInput
	require.NoError(t, json.Unmarshal([]byte(`{"models":[{"model":"magi-2","pricing":{"video_prices":[{"resolution":"1080p","reference_video":false,"price_per_second":0.4}]}}]}`), &in))
	require.NoError(t, s.updatePricing(context.Background(), a.group, "video", in))
	price := matchGroupModelPricing(a.group, "magi-2")
	require.NotNil(t, price)
	require.Len(t, price.Intervals, 1)
	require.Equal(t, "1080p", price.Intervals[0].TierLabel)

	// Reject 720p or reference_video=true
	in.Models[0].Pricing.VideoPrices[0].ReferenceVideo = true
	require.Error(t, s.updatePricing(context.Background(), a.group, "video", in))
	in.Models[0].Pricing.VideoPrices[0].ReferenceVideo = false
	in.Models[0].Pricing.VideoPrices[0].Resolution = "720p"
	require.Error(t, s.updatePricing(context.Background(), a.group, "video", in))
}

func TestMagiDispatchLifecycleAndFailureRefund(t *testing.T) {
	w, repo, upstream, task := doneBotDispatchFixture(t, DoneBotDispatchMagi)
	require.NoError(t, w.processDoneBot(context.Background(), &task))
	require.Equal(t, "completed", task.State)
	require.Len(t, upstream.posts, 1)
	require.NotNil(t, repo.settled)
	require.False(t, repo.settled.Failure)
	require.InDelta(t, 0.6, repo.settled.ActualAmount, 1e-8)
	require.Equal(t, "completed", gjson.GetBytes(task.PublicBody(), "status").String())
	require.Equal(t, task.TaskID, gjson.GetBytes(task.PublicBody(), "task_id").String())

	// Failure refund on terminal upstream failure
	w2, repo2, upstream2, task2 := doneBotDispatchFixture(t, DoneBotDispatchMagi)
	upstream2.terminalFailure[1] = true
	require.NoError(t, w2.processDoneBot(context.Background(), &task2))
	require.Equal(t, "failed", task2.State)
	require.NotNil(t, repo2.settled)
	require.True(t, repo2.settled.Failure)
}
