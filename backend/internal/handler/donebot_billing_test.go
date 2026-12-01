package handler

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/Wei-Shaw/sub2api/internal/server/middleware"
	"github.com/Wei-Shaw/sub2api/internal/service"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/require"
)

func TestDoneBotBillingErrorsPreserveProtocolAndRateLimits(t *testing.T) {
	for _, credential := range []string{"sk-donebot-fixture", "sk-personal-fixture"} {
		for _, err := range []error{service.ErrInsufficientBalance, service.ErrGroupRPMExceeded, service.ErrBillingServiceUnavailable} {
			c, _ := gin.CreateTestContext(httptest.NewRecorder())
			c.Request = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
			c.Set(string(middleware.ContextKeyAPIKey), &service.APIKey{Key: credential})
			status, code, message, retry := billingErrorDetailsForRequest(c, err)
			baseline, expectedCode, expectedMessage, _ := billingErrorDetails(err)
			if credential == "sk-donebot-fixture" && err == service.ErrInsufficientBalance {
				baseline = http.StatusPaymentRequired
			}
			require.Equal(t, baseline, status)
			require.Equal(t, expectedCode, code)
			require.Equal(t, expectedMessage, message)
			if err == service.ErrGroupRPMExceeded {
				require.Positive(t, retry)
			}
		}
	}
}

func TestParseSpendRangeQuery(t *testing.T) {
	_, _, hasRange, err := parseSpendRangeQuery("", "")
	require.NoError(t, err)
	require.False(t, hasRange)

	start, end, hasRange, err := parseSpendRangeQuery("2026-11-30T16:00:00.000Z", "2026-12-01T15:59:59.999Z")
	require.NoError(t, err)
	require.True(t, hasRange)
	require.Equal(t, time.Date(2026, 11, 30, 16, 0, 0, 0, time.UTC), start)
	require.Equal(t, time.Date(2026, 12, 1, 15, 59, 59, 999_000_000, time.UTC), end)

	lastStart, lastEnd, hasRange, err := parseSpendRangeQuery("2026-10-31T16:00:00Z", "2026-11-30T15:59:59Z")
	require.NoError(t, err)
	require.True(t, hasRange)
	require.True(t, lastEnd.After(lastStart))

	for _, tc := range [][2]string{
		{"2026-12-01T00:00:00Z", ""},
		{"", "2026-12-01T00:00:00Z"},
		{"not-a-time", "2026-12-01T00:00:00Z"},
		{"2026-12-02T00:00:00Z", "2026-12-01T00:00:00Z"},
		{"2025-01-01T00:00:00Z", "2026-12-01T00:00:00Z"},
	} {
		_, _, _, err = parseSpendRangeQuery(tc[0], tc[1])
		require.Error(t, err, "expected error for %v", tc)
	}
}
