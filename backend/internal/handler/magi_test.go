//go:build unit

package handler

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Wei-Shaw/sub2api/internal/config"
	middleware "github.com/Wei-Shaw/sub2api/internal/server/middleware"
	"github.com/Wei-Shaw/sub2api/internal/service"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/require"
)

func magiHandlerContext(method, task string) (*gin.Context, *httptest.ResponseRecorder) {
	c, w := grokMediaSlotContext(context.Background(), method == http.MethodPost)
	key, _ := middleware.GetAPIKeyFromContext(c)
	key.Group.Platform, key.Group.RateMultiplier = service.PlatformOpenAI, 1
	key.Group.AllowImageGeneration = false
	price := .3
	key.Group.ModelPricing = []service.ChannelModelPricing{{Models: []string{"public-magi"}, BillingMode: service.BillingModeVideo, Intervals: []service.PricingInterval{{TierLabel: "1080p", PerRequestPrice: &price}}}}
	body, path := "", "/v1/videos/"+task
	if method == http.MethodPost {
		body, path = `{"model":"public-magi","prompt":"aerial highway","duration":6,"resolution":"1080p","ratio":"16:9"}`, "/v1/videos"
	}
	c.Request = httptest.NewRequest(method, path, strings.NewReader(body))
	c.Request.Header.Set("Content-Type", "application/json")
	c.Params = gin.Params{{Key: "request_id", Value: task}}
	return c, w
}

func TestMagiGatewayRoutesAndKeepsTaskOwnershipAtZeroBalance(t *testing.T) {
	h, slots, bindings, upstream := newGrokMediaSlotHandler(t, false, false, service.PlatformOpenAI, "magi")
	upstream.call = func(req *http.Request, _ int64) (*http.Response, error) {
		if req.Method == http.MethodPost {
			require.Equal(t, "/v1/videos", req.URL.Path)
			body, err := io.ReadAll(req.Body)
			require.NoError(t, err)
			require.Contains(t, string(body), `"model":"magi-2"`)
		} else {
			require.Equal(t, "/v1/videos/task-magi", req.URL.Path)
		}
		return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"id":"task-magi","task_id":"task-magi","status":"queued"}`))}, nil
	}
	c, w := magiHandlerContext(http.MethodPost, "")
	h.DoneBotVideoGeneration(c)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.Contains(t, w.Body.String(), `"task_id":"task-magi"`)
	require.NotEmpty(t, bindings.pending)

	billing := service.NewBillingCacheService(newHandlerInflightCache(0), nil, nil, nil, nil, nil, &config.Config{}, nil)
	t.Cleanup(billing.Stop)
	h.billingCacheService = billing
	c, w = magiHandlerContext(http.MethodGet, "task-magi")
	h.DoneBotVideoStatus(c)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())

	for _, scope := range []string{"user", "key", "group", "task"} {
		c, w = magiHandlerContext(http.MethodGet, "task-magi")
		key, _ := middleware.GetAPIKeyFromContext(c)
		switch scope {
		case "user":
			c.Set(string(middleware.ContextKeyUser), middleware.AuthSubject{UserID: 11})
		case "key":
			key.ID++
		case "group":
			gid := int64(25)
			key.GroupID = &gid
		case "task":
			c.Params[0].Value = "other-task"
		}
		before := upstream.calls
		h.DoneBotVideoStatus(c)
		require.Equal(t, http.StatusNotFound, w.Code, scope+": "+w.Body.String())
		require.Equal(t, before, upstream.calls)
	}

	c, w = magiHandlerContext(http.MethodGet, "task-magi")
	h.DoneBotVideoContent(c)
	require.Equal(t, http.StatusConflict, w.Code, w.Body.String())
	require.Equal(t, "3", w.Header().Get("Retry-After"))
	slots.assertReleased(t)
}

func TestMagiUnifiedMediaCreateAndRejectsInvalid(t *testing.T) {
	h, slots, _, upstream := newGrokMediaSlotHandler(t, false, false, service.PlatformOpenAI, "magi")
	var forwarded string
	upstream.call = func(req *http.Request, _ int64) (*http.Response, error) {
		body, err := io.ReadAll(req.Body)
		require.NoError(t, err)
		forwarded = string(body)
		return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"id":"task-u","task_id":"task-u","status":"queued"}`))}, nil
	}
	c, w := magiHandlerContext(http.MethodPost, "")
	c.Request.Body = io.NopCloser(strings.NewReader(`{"protocol":"donebot.media.v1","model":"public-magi","mode":"first_frame","prompt":"camera moves","duration":6,"resolution":"1080p","aspect_ratio":"16:9","references":[{"type":"image","role":"first_frame","url":"https://assets.invalid/start.jpg"}]}`))
	h.DoneBotVideoGeneration(c)
	require.Equal(t, http.StatusAccepted, w.Code, w.Body.String())
	require.Contains(t, w.Body.String(), `"content_url":"/v1/videos/dbvideo_`)
	require.Contains(t, forwarded, `"model":"magi-2"`)
	require.Contains(t, forwarded, `"first_frame_url":"https://assets.invalid/start.jpg"`)
	require.Contains(t, forwarded, `"ratio":"16:9"`)
	slots.assertReleased(t)

	for _, scenario := range []string{"multipart", "stream", "edit", "720p", "4", "31", "adaptive"} {
		h, slots, _, upstream := newGrokMediaSlotHandler(t, false, false, service.PlatformOpenAI, "magi")
		c, w := magiHandlerContext(http.MethodPost, "")
		switch scenario {
		case "multipart":
			c.Request.Header.Set("Content-Type", "multipart/form-data; boundary=fixture")
		case "stream":
			c.Request.Body = io.NopCloser(strings.NewReader(`{"model":"public-magi","prompt":"waves","duration":6,"resolution":"1080p","ratio":"16:9","stream":true}`))
		case "edit":
			c.Request.URL.Path = "/v1/videos/edits"
		case "720p":
			c.Request.Body = io.NopCloser(strings.NewReader(`{"model":"public-magi","prompt":"waves","duration":6,"resolution":"720p","ratio":"16:9"}`))
		case "adaptive":
			c.Request.Body = io.NopCloser(strings.NewReader(`{"model":"public-magi","prompt":"waves","duration":6,"resolution":"1080p","ratio":"adaptive"}`))
		default:
			c.Request.Body = io.NopCloser(strings.NewReader(fmt.Sprintf(`{"model":"public-magi","prompt":"waves","duration":%s,"resolution":"1080p","ratio":"16:9"}`, scenario)))
		}
		h.DoneBotVideoGeneration(c)
		if scenario == "multipart" {
			require.Equal(t, http.StatusUnsupportedMediaType, w.Code, w.Body.String())
		} else {
			require.Equal(t, http.StatusBadRequest, w.Code, w.Body.String())
		}
		require.Zero(t, upstream.calls)
		slots.assertReleased(t)
	}
}
