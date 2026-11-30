package donebotmcpmarket

import (
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/require"
)

func testRandomHexKey(t *testing.T) string {
	t.Helper()
	buf := make([]byte, 32)
	_, err := rand.Read(buf)
	require.NoError(t, err)
	return hex.EncodeToString(buf)
}

func rc4Drop1024Go(key, data []byte) []byte {
	var s [256]byte
	for i := 0; i < 256; i++ {
		s[i] = byte(i)
	}
	var j byte
	for i := 0; i < 256; i++ {
		j = j + s[i] + key[i%len(key)]
		s[i], s[j] = s[j], s[i]
	}
	var i byte
	j = 0
	for k := 0; k < 1024; k++ {
		i++
		j += s[i]
		s[i], s[j] = s[j], s[i]
	}
	out := make([]byte, len(data))
	for idx, b := range data {
		i++
		j += s[i]
		s[i], s[j] = s[j], s[i]
		out[idx] = b ^ s[s[i]+s[j]]
	}
	return out
}

func miotSignedNonceGo(ssecurityB64, nonceB64 string) ([]byte, string, error) {
	sec, err := base64.StdEncoding.DecodeString(ssecurityB64)
	if err != nil {
		return nil, "", err
	}
	nonce, err := base64.StdEncoding.DecodeString(nonceB64)
	if err != nil {
		return nil, "", err
	}
	h := sha256.New()
	h.Write(sec)
	h.Write(nonce)
	sum := h.Sum(nil)
	return sum, base64.StdEncoding.EncodeToString(sum), nil
}

func miotEncSignatureGo(uriPath, method, signedNonce string, params map[string]string) string {
	sigPath := uriPath
	if strings.HasPrefix(sigPath, "/app/") {
		sigPath = sigPath[4:]
	}
	keys := make([]string, 0, len(params))
	for k := range params {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := []string{strings.ToUpper(method), sigPath}
	for _, k := range keys {
		parts = append(parts, k+"="+params[k])
	}
	parts = append(parts, signedNonce)
	sum := sha1.Sum([]byte(strings.Join(parts, "&")))
	return base64.StdEncoding.EncodeToString(sum[:])
}

func TestCommerceIoTSeedMetadata(t *testing.T) {
	db := openTestSQLiteDB(t)
	svc := New(db, true)
	ctx := context.Background()
	require.NoError(t, svc.EnsureSeedData(ctx))

	qc, err := svc.GetPublishedItemBySlug(ctx, "qianchuan-ads")
	require.NoError(t, err)
	require.Equal(t, "ecommerce", qc.CategorySlug)
	require.Equal(t, "qianchuan", qc.IconKey)
	require.Equal(t, ThresholdL3Business, qc.ThresholdLevel)
	require.True(t, qc.SupportsMulti)
	require.True(t, qc.HasHighRiskTools)
	require.Equal(t, 2, qc.HighRiskToolCount)
	require.Equal(t, RiskL2Funds, qc.MaxRiskLevel)
	require.Len(t, qc.Tools, 14)

	mijia, err := svc.GetPublishedItemBySlug(ctx, "mijia-smart-home")
	require.NoError(t, err)
	require.Equal(t, "life", mijia.CategorySlug)
	require.Equal(t, "mijia", mijia.IconKey)
	require.Equal(t, ThresholdL2OAuth, mijia.ThresholdLevel)
	require.True(t, mijia.SupportsMulti)
	require.False(t, mijia.HasHighRiskTools)
	require.Equal(t, RiskL1Write, mijia.MaxRiskLevel)
	require.Len(t, mijia.Tools, 9)
}

func TestQianchuanManagedBundleLiveMockAndRollingRefresh(t *testing.T) {
	const (
		appID      = "1800000012345678"
		appSecret  = "qc_secret_super_sensitive_9988"
		advID      = "1765432109876543"
		seedAccess = "qc_acc_expired_v0"
		seedRef    = "qc_ref_initial_v0"
		refreshed1 = "qc_acc_fresh_v1"
		newRef1    = "qc_ref_rotated_v1"
		refreshed2 = "qc_acc_fresh_v2"
		newRef2    = "qc_ref_rotated_v2"
	)

	var refreshCount atomic.Int32
	var walletCalls atomic.Int32
	var activeRefresh atomic.Value
	activeRefresh.Store(seedRef)
	var activeAccess atomic.Value
	activeAccess.Store(seedAccess)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/open_api/oauth2/refresh_token/":
			require.Equal(t, http.MethodPost, r.Method)
			var body map[string]any
			require.NoError(t, json.NewDecoder(r.Body).Decode(&body))
			require.Equal(t, appSecret, body["secret"])
			gotRef, _ := body["refresh_token"].(string)
			wantRef := activeRefresh.Load().(string)
			if gotRef != wantRef {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code":    40107,
					"message": fmt.Sprintf("stale refresh_token %s (expected %s)", gotRef, wantRef),
				})
				return
			}
			n := refreshCount.Add(1)
			nextAcc := refreshed1
			nextRef := newRef1
			if n >= 2 {
				nextAcc = refreshed2
				nextRef = newRef2
			}
			activeAccess.Store(nextAcc)
			activeRefresh.Store(nextRef)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code":    0,
				"message": "OK",
				"data": map[string]any{
					"access_token":             nextAcc,
					"expires_in":               86400,
					"refresh_token":            nextRef,
					"refresh_token_expires_in": 2592000,
				},
			})

		case "/open_api/oauth2/advertiser/get/":
			require.Equal(t, appID, r.URL.Query().Get("app_id"))
			require.Equal(t, appSecret, r.URL.Query().Get("secret"))
			require.Equal(t, activeAccess.Load().(string), r.URL.Query().Get("access_token"))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"list": []map[string]any{
						{"advertiser_id": 1765432109876543, "advertiser_name": "测试千川旗舰店", "is_valid": true},
					},
				},
			})

		case "/open_api/v1.0/qianchuan/finance/wallet/get/":
			c := walletCalls.Add(1)
			// Simulate unexpected 40102 token expiry on 2nd wallet call to verify retry & second rotation
			if c == 2 && r.Header.Get("Access-Token") == refreshed1 {
				_ = json.NewEncoder(w).Encode(map[string]any{"code": 40102, "message": "access token expired"})
				return
			}
			require.Equal(t, activeAccess.Load().(string), r.Header.Get("Access-Token"))
			require.Equal(t, advID, r.URL.Query().Get("advertiser_id"))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{"total_balance_abs": 12800.5, "grant_balance": 200.0},
			})

		case "/open_api/v1.0/qianchuan/report/uni_promotion/get/":
			require.Equal(t, activeAccess.Load().(string), r.Header.Get("Access-Token"))
			require.Contains(t, r.URL.Query().Get("fields"), "stat_cost")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{"stat_cost": 5200.0, "total_prepay_and_pay_order_roi2": 3.45},
			})

		case "/open_api/v1.0/qianchuan/ad/status/update/":
			require.Equal(t, http.MethodPost, r.Method)
			var body map[string]any
			require.NoError(t, json.NewDecoder(r.Body).Decode(&body))
			require.Equal(t, "DISABLE", body["opt_status"])
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "data": map[string]any{"ad_ids": body["ad_ids"]}})

		case "/open_api/v1.0/qianchuan/ad/budget/update/":
			// Echo secret in upstream error to verify redaction
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code":    40002,
				"message": fmt.Sprintf("no permission for secret=%s token=%s", appSecret, activeAccess.Load().(string)),
			})

		default:
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 404, "message": "not found: " + r.URL.Path})
		}
	}))
	defer srv.Close()

	stateDir := t.TempDir()
	stateFile := filepath.Join(stateDir, "qianchuan.enc")
	stateKey := testRandomHexKey(t)

	// Initial bundle has an already-expired access_token -> initialize probe must auto-refresh and persist rotated refresh_token!
	seedBundle, err := json.Marshal(map[string]any{
		"access_token":             seedAccess,
		"access_token_expires_at":  1000, // already expired
		"refresh_token":            seedRef,
		"refresh_token_expires_at": 9999999999000,
		"updated_at":               1000,
	})
	require.NoError(t, err)

	baseEnv := []string{
		"QIANCHUAN_APP_ID=" + appID,
		"QIANCHUAN_APP_SECRET=" + appSecret,
		"QIANCHUAN_TOKEN_BUNDLE=" + string(seedBundle),
		"QIANCHUAN_ADVERTISER_ID=" + advID,
		"QIANCHUAN_BASE_URL=" + srv.URL,
		"MCP_STATE_FILE=" + stateFile,
		"MCP_STATE_KEY=" + stateKey,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	}

	client1 := startMCPBundleProcess(t, "qianchuan-ads-mcp.mjs", baseEnv)
	initResp := client1.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.Nil(t, initResp["error"])
	client1.notify(t, "notifications/initialized", nil)
	require.Equal(t, int32(1), refreshCount.Load(), "expired access_token should trigger rolling refresh on init")

	// Verify encrypted state file exists and contains ZERO plaintext tokens
	encBytes, err := os.ReadFile(stateFile)
	require.NoError(t, err)
	encStr := string(encBytes)
	require.NotContains(t, encStr, refreshed1)
	require.NotContains(t, encStr, newRef1)
	require.NotContains(t, encStr, seedRef)

	// Verify all 14 tools are registered
	listResp := client1.call(t, "tools/list", nil)
	tools := listResp["result"].(map[string]any)["tools"].([]any)
	require.Len(t, tools, 14)

	// Wallet + Uni promotion report succeed
	w1 := client1.call(t, "tools/call", map[string]any{"name": "qianchuan_get_wallet", "arguments": map[string]any{}})
	require.False(t, w1["result"].(map[string]any)["isError"].(bool))
	require.Contains(t, w1["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string), "12800.5")

	uni := client1.call(t, "tools/call", map[string]any{
		"name":      "qianchuan_get_uni_promotion_report",
		"arguments": map[string]any{"start_date": "2026-11-01", "end_date": "2026-11-30"},
	})
	require.False(t, uni["result"].(map[string]any)["isError"].(bool))
	require.Contains(t, uni["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string), "3.45")

	// DELETE opt_status MUST be hard-blocked before hitting upstream
	delResp := client1.call(t, "tools/call", map[string]any{
		"name":      "qianchuan_update_ad_status",
		"arguments": map[string]any{"ad_ids": []string{"999001"}, "opt_status": "DELETE"},
	})
	delRes := delResp["result"].(map[string]any)
	require.True(t, delRes["isError"].(bool))
	require.Contains(t, delRes["content"].([]any)[0].(map[string]any)["text"].(string), "禁止")

	// DISABLE works cleanly
	disResp := client1.call(t, "tools/call", map[string]any{
		"name":      "qianchuan_update_ad_status",
		"arguments": map[string]any{"ad_ids": []string{"999001"}, "opt_status": "DISABLE"},
	})
	require.False(t, disResp["result"].(map[string]any)["isError"].(bool))

	// Restart a brand-new process with the SAME old seed env -> must load rotated token from MCP_STATE_FILE,
	// NOT call refresh with the invalidated seedRef!
	client2 := startMCPBundleProcess(t, "qianchuan-ads-mcp.mjs", baseEnv)
	initResp2 := client2.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.Nil(t, initResp2["error"])
	require.Equal(t, int32(1), refreshCount.Load(), "second process must reuse persisted fresh token without refreshing again")

	// 2nd wallet call simulates upstream 40102 -> refreshes using newRef1 (NOT seedRef!) -> rotates to v2
	w2 := client2.call(t, "tools/call", map[string]any{"name": "qianchuan_get_wallet", "arguments": map[string]any{}})
	require.False(t, w2["result"].(map[string]any)["isError"].(bool))
	require.Equal(t, int32(2), refreshCount.Load())

	// Upstream error redacts appSecret and access_token
	errResp := client2.call(t, "tools/call", map[string]any{
		"name":      "qianchuan_update_ad_budget",
		"arguments": map[string]any{"updates": []map[string]any{{"ad_id": "999001", "budget": 500}}},
	})
	errRes := errResp["result"].(map[string]any)
	require.True(t, errRes["isError"].(bool))
	errText := errRes["content"].([]any)[0].(map[string]any)["text"].(string)
	require.NotContains(t, errText, appSecret)
	require.NotContains(t, errText, refreshed2)
	require.Contains(t, errText, "[REDACTED]")
}

func TestMijiaManagedBundleLiveMockAndLockWriteBan(t *testing.T) {
	const (
		userID        = "1234567890"
		passToken     = "V1:mijia_pass_token_secret_001"
		ssecurityV1   = "c3NlY3VyaXR5X3YxXzE2Yg=="
		ssecurityV2   = "c3NlY3VyaXR5X3YyXzE2Yg=="
		serviceTokV1  = "svc_token_v1_secret_aaa"
		serviceTokV2  = "svc_token_v2_secret_bbb"
		didLight      = "100001"
		didCamera     = "100002"
		didLock       = "100003"
		didHiddenLock = "100004"
	)

	var activeSec atomic.Value
	activeSec.Store(ssecurityV1)
	var activeSvcTok atomic.Value
	activeSvcTok.Store(serviceTokV1)
	var forceExpireNextPropGet atomic.Bool
	var refreshCalls atomic.Int32
	var lockWriteHits atomic.Int32
	var cameraWriteHits atomic.Int32
	var lightWriteHits atomic.Int32

	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		// 1. miot-spec.org mock endpoints
		case r.URL.Path == "/miot-spec-v2/instances":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"instances": []map[string]any{
					{"model": "yeelink.light.ceiling1", "type": "urn:miot-spec-v2:device:light:0000A001:yeelink-ceiling1:1", "status": "released"},
					{"model": "chuangmi.camera.029a02", "type": "urn:miot-spec-v2:device:camera:0000A01C:chuangmi-029a02:1", "status": "released"},
					{"model": "lumi.lock.mcn01", "type": "urn:miot-spec-v2:device:lock:0000A038:lumi-mcn01:1", "status": "released"},
				},
			})
			return

		case r.URL.Path == "/miot-spec-v2/instance":
			w.Header().Set("Content-Type", "application/json")
			urn := r.URL.Query().Get("type")
			switch {
			case strings.Contains(urn, ":device:light:"):
				_ = json.NewEncoder(w).Encode(map[string]any{
					"type":        urn,
					"description": "Light",
					"services": []map[string]any{
						{
							"iid":         2,
							"type":        "urn:miot-spec-v2:service:light:00007802:yeelink-ceiling1:1",
							"description": "Light",
							"properties": []map[string]any{
								{"iid": 1, "type": "urn:miot-spec-v2:property:on:00000006:yeelink-ceiling1:1", "format": "bool", "access": []string{"read", "write"}},
								{"iid": 2, "type": "urn:miot-spec-v2:property:brightness:0000000D:yeelink-ceiling1:1", "format": "uint8", "access": []string{"read", "write"}},
							},
						},
					},
				})
			case strings.Contains(urn, ":device:camera:"):
				_ = json.NewEncoder(w).Encode(map[string]any{
					"type":        urn,
					"description": "Camera",
					"services": []map[string]any{
						{
							"iid":         2,
							"type":        "urn:miot-spec-v2:service:camera-control:0000782F:chuangmi-029a02:1",
							"description": "Camera Control",
							"properties": []map[string]any{
								{"iid": 1, "type": "urn:miot-spec-v2:property:on:00000006:chuangmi-029a02:1", "format": "bool", "access": []string{"read", "write"}},
							},
							"actions": []map[string]any{
								{"iid": 1, "type": "urn:miot-spec-v2:action:ptz-calibrate:00002852:chuangmi-029a02:1", "description": "PTZ Calibrate"},
							},
						},
					},
				})
			case strings.Contains(urn, ":device:lock:"):
				_ = json.NewEncoder(w).Encode(map[string]any{
					"type":        urn,
					"description": "Door Lock",
					"services": []map[string]any{
						{
							"iid":         3,
							"type":        "urn:miot-spec-v2:service:lock:00007855:lumi-mcn01:1",
							"description": "Lock",
							"properties": []map[string]any{
								{"iid": 1, "type": "urn:miot-spec-v2:property:door-state:0000006B:lumi-mcn01:1", "format": "uint8", "access": []string{"read"}},
							},
							"actions": []map[string]any{
								{"iid": 1, "type": "urn:miot-spec-v2:action:unlock:00002801:lumi-mcn01:1", "description": "Unlock"},
							},
						},
					},
				})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
			return

		// 2. Xiaomi Account silent refresh endpoints
		case r.URL.Path == "/pass/serviceLogin":
			require.Contains(t, r.Header.Get("Cookie"), "passToken="+passToken)
			refreshCalls.Add(1)
			_, _ = w.Write([]byte("&&&START&&&" + fmt.Sprintf(
				`{"code":0,"ssecurity":%q,"location":"%s/sts?ticket=ok"}`,
				ssecurityV2, srvURL,
			)))
			return

		case r.URL.Path == "/sts":
			activeSec.Store(ssecurityV2)
			activeSvcTok.Store(serviceTokV2)
			http.SetCookie(w, &http.Cookie{Name: "serviceToken", Value: serviceTokV2, Path: "/"})
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("ok"))
			return
		}

		// 3. MIoT Cloud RC4-drop1024 encrypted endpoints
		if !strings.Contains(r.Header.Get("Cookie"), "serviceToken="+activeSvcTok.Load().(string)) {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"code":401,"message":"unauthorized"}`))
			return
		}
		if r.URL.Path == "/app/miotspec/prop/get" && forceExpireNextPropGet.CompareAndSwap(true, false) {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"code":401,"message":"serviceToken expired"}`))
			return
		}

		require.NoError(t, r.ParseForm())
		nonce := r.FormValue("_nonce")
		encData := r.FormValue("data")
		encHash := r.FormValue("rc4_hash__")
		gotSig := r.FormValue("signature")
		gotSec := r.FormValue("ssecurity")
		require.Equal(t, activeSec.Load().(string), gotSec)

		keyBuf, signedNonce, err := miotSignedNonceGo(gotSec, nonce)
		require.NoError(t, err)

		// Verify outer signature
		wantOuterSig := miotEncSignatureGo(r.URL.Path, "POST", signedNonce, map[string]string{
			"data":       encData,
			"rc4_hash__": encHash,
		})
		require.Equal(t, wantOuterSig, gotSig, "MIoT outer signature mismatch for %s", r.URL.Path)

		// Decrypt data & rc4_hash__
		decDataBytes, err := base64.StdEncoding.DecodeString(encData)
		require.NoError(t, err)
		plainJSON := string(rc4Drop1024Go(keyBuf, decDataBytes))

		decHashBytes, err := base64.StdEncoding.DecodeString(encHash)
		require.NoError(t, err)
		gotPlainHash := string(rc4Drop1024Go(keyBuf, decHashBytes))
		wantPlainHash := miotEncSignatureGo(r.URL.Path, "POST", signedNonce, map[string]string{"data": plainJSON})
		require.Equal(t, wantPlainHash, gotPlainHash, "MIoT rc4_hash__ mismatch for %s", r.URL.Path)

		var reqPayload map[string]any
		require.NoError(t, json.Unmarshal([]byte(plainJSON), &reqPayload))

		var respObj map[string]any
		switch r.URL.Path {
		case "/app/v2/homeroom/gethome":
			respObj = map[string]any{
				"code": 0,
				"result": map[string]any{
					"homelist": []map[string]any{
						{
							"id":   "9001",
							"name": "温馨的家",
							"uid":  userID,
							"dids": []string{didLight, didCamera, didLock, didHiddenLock},
							"roomlist": []map[string]any{
								{"id": "r1", "name": "客厅", "dids": []string{didLight, didCamera}},
								{"id": "r2", "name": "玄关", "dids": []string{didLock, didHiddenLock}},
							},
						},
					},
				},
			}

		case "/app/v2/home/device_list_page":
			respObj = map[string]any{
				"code": 0,
				"result": map[string]any{
					"has_more": false,
					"list": []map[string]any{
						{"did": didLight, "name": "客厅吸顶灯", "model": "yeelink.light.ceiling1", "spec_type": "urn:miot-spec-v2:device:light:0000A001:yeelink-ceiling1:1", "isOnline": true},
						{"did": didCamera, "name": "客厅云台摄像头", "model": "chuangmi.camera.029a02", "spec_type": "urn:miot-spec-v2:device:camera:0000A01C:chuangmi-029a02:1", "isOnline": true},
						{"did": didLock, "name": "大门智能门锁", "model": "lumi.lock.mcn01", "spec_type": "urn:miot-spec-v2:device:lock:0000A038:lumi-mcn01:1", "isOnline": true},
						// Disguised name without "锁", but spec_type is :device:lock:
						{"did": didHiddenLock, "name": "玄关入口设备", "model": "custom.entry.v1", "spec_type": "urn:miot-spec-v2:device:lock:0000A038:custom-entry:1", "isOnline": true},
					},
				},
			}

		case "/app/miotspec/prop/get":
			params := reqPayload["params"].([]any)
			results := make([]map[string]any, 0, len(params))
			for _, item := range params {
				m := item.(map[string]any)
				val := any(88)
				if m["did"] == didLight {
					val = true
				}
				results = append(results, map[string]any{
					"did":   m["did"],
					"siid":  m["siid"],
					"piid":  m["piid"],
					"code":  0,
					"value": val,
				})
			}
			respObj = map[string]any{"code": 0, "result": results}

		case "/app/miotspec/prop/set":
			for _, item := range reqPayload["params"].([]any) {
				m := item.(map[string]any)
				switch m["did"] {
				case didLock, didHiddenLock:
					lockWriteHits.Add(1)
				case didCamera:
					cameraWriteHits.Add(1)
				case didLight:
					lightWriteHits.Add(1)
				}
			}
			respObj = map[string]any{"code": 0, "result": []map[string]any{{"code": 0}}}

		case "/app/miotspec/action":
			params := reqPayload["params"].(map[string]any)
			switch params["did"] {
			case didLock, didHiddenLock:
				lockWriteHits.Add(1)
			case didCamera:
				cameraWriteHits.Add(1)
			}
			respObj = map[string]any{"code": 0, "result": map[string]any{"code": 0}}

		case "/app/appgateway/miot/appsceneservice/AppSceneService/GetSceneList":
			respObj = map[string]any{
				"code": 0,
				"result": map[string]any{
					"scene_info_list": []map[string]any{
						{"scene_id": "sc_movie", "name": "客厅观影模式", "enable": true, "setting": map[string]any{"actions": []map[string]any{{"did": didLight}}}},
						{"scene_id": "sc_unlock_name", "name": "一键远程开锁", "enable": true, "setting": map[string]any{"actions": []map[string]any{}}},
						// Benign name, numeric lock did hidden inside nested actions!
						{"scene_id": "sc_sneaky_lock", "name": "欢迎回家", "enable": true, "setting": map[string]any{"actions": []map[string]any{{"did": 100003}}}},
					},
				},
			}

		case "/app/appgateway/miot/appsceneservice/AppSceneService/RunScene":
			sid := reqPayload["scene_id"].(string)
			if sid != "sc_movie" {
				lockWriteHits.Add(1)
			}
			respObj = map[string]any{"code": 0, "result": true}

		default:
			w.WriteHeader(http.StatusNotFound)
			return
		}

		respBytes, err := json.Marshal(respObj)
		require.NoError(t, err)
		encResp := base64.StdEncoding.EncodeToString(rc4Drop1024Go(keyBuf, respBytes))
		_, _ = w.Write([]byte(encResp))
	}))
	defer srv.Close()
	srvURL = srv.URL

	stateDir := t.TempDir()
	stateFile := filepath.Join(stateDir, "mijia.enc")
	stateKey := testRandomHexKey(t)

	authJSON, err := json.Marshal(map[string]any{
		"userId":       userID,
		"passToken":    passToken,
		"ssecurity":    ssecurityV1,
		"serviceToken": serviceTokV1,
		"deviceId":     "TESTDEV001",
	})
	require.NoError(t, err)

	client := startMCPBundleProcess(t, "mijia-smart-home-mcp.mjs", []string{
		"MIJIA_AUTH_JSON=" + string(authJSON),
		"MIJIA_API_BASE_URL=" + srv.URL,
		"MIJIA_ACCOUNT_BASE_URL=" + srv.URL,
		"MIJIA_SPEC_BASE_URL=" + srv.URL,
		"MCP_STATE_FILE=" + stateFile,
		"MCP_STATE_KEY=" + stateKey,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})

	// 1. Initialize + tools/list
	initResp := client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.Nil(t, initResp["error"])
	client.notify(t, "notifications/initialized", nil)

	listResp := client.call(t, "tools/list", nil)
	tools := listResp["result"].(map[string]any)["tools"].([]any)
	require.Len(t, tools, 9)

	// 2. List devices -> locks marked read_only_lock, light & camera marked normal
	devResp := client.call(t, "tools/call", map[string]any{"name": "mijia_list_devices", "arguments": map[string]any{}})
	devText := devResp["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string)
	require.False(t, devResp["result"].(map[string]any)["isError"].(bool))
	require.Contains(t, devText, `"read_only_lock"`)
	require.Contains(t, devText, "客厅云台摄像头")

	// 3. Read-only query on door lock battery/status MUST SUCCEED
	lockRead := client.call(t, "tools/call", map[string]any{
		"name":      "mijia_get_properties",
		"arguments": map[string]any{"properties": []map[string]any{{"did": didLock, "siid": 3, "piid": 1}}},
	})
	require.False(t, lockRead["result"].(map[string]any)["isError"].(bool))
	require.Contains(t, lockRead["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string), "88")

	// 4. Normal light & camera controls MUST SUCCEED (camera does NOT require special single-shot ban)
	lightCtrl := client.call(t, "tools/call", map[string]any{
		"name":      "mijia_control_device",
		"arguments": map[string]any{"did": didLight, "on": true, "brightness": 75},
	})
	require.False(t, lightCtrl["result"].(map[string]any)["isError"].(bool))

	camCtrl := client.call(t, "tools/call", map[string]any{
		"name":      "mijia_control_device",
		"arguments": map[string]any{"did": didCamera, "on": false},
	})
	require.False(t, camCtrl["result"].(map[string]any)["isError"].(bool))

	camAct := client.call(t, "tools/call", map[string]any{
		"name":      "mijia_call_action",
		"arguments": map[string]any{"did": didCamera, "siid": 2, "aiid": 1, "in": []any{}},
	})
	require.False(t, camAct["result"].(map[string]any)["isError"].(bool))

	require.Equal(t, int32(2), lightWriteHits.Load(), "light control applied both on and brightness properties")
	require.Equal(t, int32(2), cameraWriteHits.Load())

	// 5. ALL write/control/action/scene operations on ANY door lock MUST BE HARD-BLOCKED!
	for _, tc := range []struct {
		label string
		name  string
		args  map[string]any
	}{
		{"control_lock", "mijia_control_device", map[string]any{"did": didLock, "on": true}},
		{"control_hidden_lock", "mijia_control_device", map[string]any{"did": didHiddenLock, "on": true}},
		{"set_prop_lock", "mijia_set_properties", map[string]any{"properties": []map[string]any{{"did": didLock, "siid": 3, "piid": 1, "value": 1}}}},
		{"set_prop_unknown_did", "mijia_set_properties", map[string]any{"properties": []map[string]any{{"did": "999999", "siid": 3, "piid": 1, "value": 1}}}},
		{"call_action_unlock", "mijia_call_action", map[string]any{"did": didLock, "siid": 3, "aiid": 1, "in": []any{}}},
		{"call_action_hidden_lock", "mijia_call_action", map[string]any{"did": didHiddenLock, "siid": 3, "aiid": 1, "in": []any{}}},
		{"run_scene_unlock_name", "mijia_run_scene", map[string]any{"scene_id": "sc_unlock_name"}},
		{"run_scene_sneaky_numeric_lock_did", "mijia_run_scene", map[string]any{"scene_id": "sc_sneaky_lock"}},
		{"run_scene_unknown", "mijia_run_scene", map[string]any{"scene_id": "sc_nonexistent"}},
	} {
		resp := client.call(t, "tools/call", map[string]any{"name": tc.name, "arguments": tc.args})
		res := resp["result"].(map[string]any)
		require.True(t, res["isError"].(bool), "case %s MUST be rejected", tc.label)
	}
	require.Equal(t, int32(0), lockWriteHits.Load(), "upstream must receive ZERO write requests targeting door locks or lock scenes")

	// Normal scene without lock succeeds
	movieScene := client.call(t, "tools/call", map[string]any{"name": "mijia_run_scene", "arguments": map[string]any{"scene_id": "sc_movie"}})
	require.False(t, movieScene["result"].(map[string]any)["isError"].(bool))

	// 6. Silent refresh via passToken on HTTP 401 -> encrypts new tokens into MCP_STATE_FILE & retries seamlessly
	forceExpireNextPropGet.Store(true)
	afterExpire := client.call(t, "tools/call", map[string]any{
		"name":      "mijia_get_properties",
		"arguments": map[string]any{"properties": []map[string]any{{"did": didLight, "siid": 2, "piid": 1}}},
	})
	require.False(t, afterExpire["result"].(map[string]any)["isError"].(bool))
	require.Equal(t, int32(1), refreshCalls.Load())

	encBytes, err := os.ReadFile(stateFile)
	require.NoError(t, err)
	encStr := string(encBytes)
	require.NotContains(t, encStr, passToken)
	require.NotContains(t, encStr, serviceTokV2)
	require.NotContains(t, encStr, ssecurityV2)
}
