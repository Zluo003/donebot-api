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

func xingAPIHandlerContext(method, task string) (*gin.Context, *httptest.ResponseRecorder) {
	c, w := grokMediaSlotContext(context.Background(), method == http.MethodPost)
	key, _ := middleware.GetAPIKeyFromContext(c)
	key.Group.Platform, key.Group.RateMultiplier = service.PlatformOpenAI, 1
	key.Group.AllowImageGeneration = false
	p480, p720, p1080 := .189, .299, .599
	key.Group.ModelPricing = []service.ChannelModelPricing{{
		Models:      []string{"happywan"},
		BillingMode: service.BillingModeVideo,
		Intervals: []service.PricingInterval{
			{TierLabel: "480p", PerRequestPrice: &p480},
			{TierLabel: "720p", PerRequestPrice: &p720},
			{TierLabel: "1080p", PerRequestPrice: &p1080},
		},
	}}
	body, path := "", "/v1/videos/"+task
	if method == http.MethodPost {
		body, path = `{"model":"happywan","prompt":"aerial highway","duration":6,"resolution":"720p","ratio":"16:9"}`, "/v1/videos"
	}
	c.Request = httptest.NewRequest(method, path, strings.NewReader(body))
	c.Request.Header.Set("Content-Type", "application/json")
	c.Params = gin.Params{{Key: "request_id", Value: task}}
	return c, w
}

func TestXingAPIGatewayRoutesAndKeepsTaskOwnershipAtZeroBalance(t *testing.T) {
	h, slots, bindings, upstream := newGrokMediaSlotHandler(t, false, false, service.PlatformOpenAI, "xingapi")
	upstream.call = func(req *http.Request, _ int64) (*http.Response, error) {
		if req.Method == http.MethodPost {
			require.Equal(t, "/v1/videos/generations", req.URL.Path)
			body, err := io.ReadAll(req.Body)
			require.NoError(t, err)
			require.Contains(t, string(body), `"model":"happywan"`)
		} else {
			require.Equal(t, "/v1/videos/videoprep_101", req.URL.Path)
		}
		return &http.Response{
			StatusCode: 200,
			Header:     http.Header{"Content-Type": {"application/json"}},
			Body:       io.NopCloser(strings.NewReader(`{"id":"videoprep_101","object":"video","status":"queued"}`)),
		}, nil
	}
	c, w := xingAPIHandlerContext(http.MethodPost, "")
	h.DoneBotVideoGeneration(c)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.Contains(t, w.Body.String(), `"task_id":"videoprep_101"`)
	require.NotEmpty(t, bindings.pending)

	billing := service.NewBillingCacheService(newHandlerInflightCache(0), nil, nil, nil, nil, nil, &config.Config{}, nil)
	t.Cleanup(billing.Stop)
	h.billingCacheService = billing
	c, w = xingAPIHandlerContext(http.MethodGet, "videoprep_101")
	h.DoneBotVideoStatus(c)
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())

	for _, scope := range []string{"user", "key", "group", "task"} {
		c, w = xingAPIHandlerContext(http.MethodGet, "videoprep_101")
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

	c, w = xingAPIHandlerContext(http.MethodGet, "videoprep_101")
	h.DoneBotVideoContent(c)
	require.Equal(t, http.StatusConflict, w.Code, w.Body.String())
	require.Equal(t, "3", w.Header().Get("Retry-After"))
	slots.assertReleased(t)
}

func TestXingAPIUnifiedMediaCreateAndRejectsInvalid(t *testing.T) {
	h, slots, _, upstream := newGrokMediaSlotHandler(t, false, false, service.PlatformOpenAI, "xingapi")
	var forwarded string
	var upstreamPath string
	upstream.call = func(req *http.Request, _ int64) (*http.Response, error) {
		upstreamPath = req.URL.Path
		body, err := io.ReadAll(req.Body)
		require.NoError(t, err)
		forwarded = string(body)
		return &http.Response{
			StatusCode: 200,
			Header:     http.Header{"Content-Type": {"application/json"}},
			Body:       io.NopCloser(strings.NewReader(`{"id":"videoprep_u","status":"queued"}`)),
		}, nil
	}
	c, w := xingAPIHandlerContext(http.MethodPost, "")
	c.Request.Body = io.NopCloser(strings.NewReader(`{"protocol":"donebot.media.v1","model":"happywan","mode":"reference","prompt":"camera moves","duration":6,"resolution":"720p","aspect_ratio":"16:9","references":[{"type":"image","role":"reference","url":"https://assets.invalid/start.jpg"},{"type":"audio","role":"reference","url":"https://assets.invalid/bg.mp3"}],"options":{"generate_audio":false,"seed":7}}`))
	h.DoneBotVideoGeneration(c)
	require.Equal(t, http.StatusAccepted, w.Code, w.Body.String())
	require.Equal(t, "/v1/videos/generations", upstreamPath)
	require.Contains(t, w.Body.String(), `"content_url":"/v1/videos/dbvideo_`)
	require.Contains(t, forwarded, `"model":"happywan"`)
	require.Contains(t, forwarded, `"images":["https://assets.invalid/start.jpg"]`)
	require.Contains(t, forwarded, `"audios":["https://assets.invalid/bg.mp3"]`)
	require.Contains(t, forwarded, `"generate_audio":false`)
	require.Contains(t, forwarded, `"seed":7`)
	slots.assertReleased(t)

	for _, scenario := range []string{"multipart", "stream", "edit", "4k", "1", "46", "adaptive"} {
		h, slots, _, upstream := newGrokMediaSlotHandler(t, false, false, service.PlatformOpenAI, "xingapi")
		c, w := xingAPIHandlerContext(http.MethodPost, "")
		switch scenario {
		case "multipart":
			c.Request.Header.Set("Content-Type", "multipart/form-data; boundary=fixture")
		case "stream":
			c.Request.Body = io.NopCloser(strings.NewReader(`{"model":"happywan","prompt":"waves","duration":6,"resolution":"720p","ratio":"16:9","stream":true}`))
		case "edit":
			c.Request.URL.Path = "/v1/videos/edits"
		case "4k":
			c.Request.Body = io.NopCloser(strings.NewReader(`{"model":"happywan","prompt":"waves","duration":6,"resolution":"4k","ratio":"16:9"}`))
		case "adaptive":
			c.Request.Body = io.NopCloser(strings.NewReader(`{"model":"happywan","prompt":"waves","duration":6,"resolution":"720p","ratio":"adaptive"}`))
		default:
			c.Request.Body = io.NopCloser(strings.NewReader(fmt.Sprintf(`{"model":"happywan","prompt":"waves","duration":%s,"resolution":"720p","ratio":"16:9"}`, scenario)))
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
