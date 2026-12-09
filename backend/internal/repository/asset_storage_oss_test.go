//go:build unit

package repository

import (
	"context"
	"crypto/md5"
	"encoding/base64"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Wei-Shaw/sub2api/internal/config"
	"github.com/Wei-Shaw/sub2api/internal/service"
	"github.com/aliyun/alibabacloud-oss-go-sdk-v2/oss"
	"github.com/stretchr/testify/require"
)

func TestOSSStorageUploadsToAccelerationAndDownloadsDeletesThroughRegionalEndpoint(t *testing.T) {
	var mu sync.Mutex
	objects := map[string][]byte{}
	calls := []string{}
	const secret = "synthetic-oss-secret"
	handler := func(role string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			defer mu.Unlock()
			require.NotContains(t, r.URL.String(), secret)
			require.NotContains(t, r.Header.Get("Authorization"), secret)
			calls = append(calls, role+":"+r.Method)
			require.True(t, strings.HasPrefix(r.URL.Path, "/fixture-bucket/generated/"), r.URL.Path)
			switch r.Method {
			case "PUT":
				require.Equal(t, "upload", role)
				require.Contains(t, r.Header.Get("Authorization"), "OSS4-HMAC-SHA256")
				data, e := io.ReadAll(r.Body)
				require.NoError(t, e)
				objects[r.URL.Path] = data
				w.WriteHeader(200)
			case "GET":
				require.Equal(t, "regional", role)
				if r.URL.RawQuery != "" {
					require.NotEmpty(t, r.URL.Query().Get("x-oss-signature"))
				} else {
					require.Contains(t, r.Header.Get("Authorization"), "OSS4-HMAC-SHA256")
				}
				data, ok := objects[r.URL.Path]
				if !ok {
					w.WriteHeader(404)
					return
				}
				_, _ = w.Write(data)
			case "DELETE":
				require.Equal(t, "regional", role)
				delete(objects, r.URL.Path)
				w.WriteHeader(204)
			default:
				t.Errorf("unexpected method %s", r.Method)
				w.WriteHeader(405)
			}
		}
	}
	up := httptest.NewServer(handler("upload"))
	defer up.Close()
	down := httptest.NewServer(handler("regional"))
	defer down.Close()
	storage := NewOSSAssetStorage(service.DoneBotStoragePolicy{Driver: "oss", TTLHours: 4, OSS: service.DoneBotStorageS3{Endpoint: up.URL, DownloadEndpoint: down.URL, Region: "cn-hangzhou", Bucket: "fixture-bucket", AccessKeyID: "synthetic-oss-key", SecretAccessKey: secret}}, func(c *oss.Config) { c.WithUsePathStyle(true).WithRetryMaxAttempts(1) })
	require.Equal(t, "oss", storage.Kind())
	require.NoError(t, storage.TestConnection(context.Background(), "generated/"))
	mu.Lock()
	defer mu.Unlock()
	require.Empty(t, objects)
	require.Equal(t, []string{"upload:PUT", "regional:GET", "regional:GET", "regional:DELETE"}, calls)
}

func TestOSSPrivateDownloadSignatureUsesRealRegionalHostWithoutLeakingSecret(t *testing.T) {
	storage := NewOSSAssetStorage(service.DoneBotStoragePolicy{Driver: "oss", TTLHours: 4, OSS: service.DoneBotStorageS3{Endpoint: "https://oss-accelerate.aliyuncs.com", DownloadEndpoint: "https://oss-cn-hangzhou.aliyuncs.com", Region: "cn-hangzhou", Bucket: "fixture-bucket", AccessKeyID: "synthetic-key", SecretAccessKey: "synthetic-secret"}})
	result, err := storage.download.Presign(context.Background(), &oss.GetObjectRequest{Bucket: oss.Ptr(storage.bucket), Key: oss.Ptr("generated/a b.png")}, func(o *oss.PresignOptions) { o.Expires = storage.expiry })
	require.NoError(t, err)
	u, err := url.Parse(result.URL)
	require.NoError(t, err)
	require.Equal(t, "fixture-bucket.oss-cn-hangzhou.aliyuncs.com", u.Host)
	require.Equal(t, "/generated/a b.png", u.Path)
	require.Equal(t, "14400", u.Query().Get("x-oss-expires"))
	require.NotEmpty(t, u.Query().Get("x-oss-signature"))
	require.NotContains(t, result.URL, "oss-accelerate")
	require.NotContains(t, result.URL, "synthetic-secret")
	require.Equal(t, 4*time.Hour, storage.expiry)
}

func TestS3StorageConnectivityUsesActualSDKAndChecksDownloadLink(t *testing.T) {
	var mu sync.Mutex
	objects := map[string][]byte{}
	calls := []string{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		calls = append(calls, r.Method)
		require.True(t, strings.HasPrefix(r.URL.Path, "/fixture-bucket/generated/.donebot-connectivity/"))
		switch r.Method {
		case "PUT":
			data, e := io.ReadAll(r.Body)
			require.NoError(t, e)
			objects[r.URL.Path] = data
			w.WriteHeader(200)
		case "GET":
			require.NotEmpty(t, objects[r.URL.Path])
			_, _ = w.Write(objects[r.URL.Path])
		case "DELETE":
			delete(objects, r.URL.Path)
			w.WriteHeader(204)
		default:
			w.WriteHeader(405)
		}
	}))
	defer server.Close()
	storage, err := NewS3ImageStorage(context.Background(), &config.ImageStorageConfig{Endpoint: server.URL, Region: "auto", Bucket: "fixture-bucket", AccessKeyID: "synthetic-key", SecretAccessKey: "synthetic-secret", ForcePathStyle: true, PresignExpiry: 4})
	require.NoError(t, err)
	require.NoError(t, storage.TestConnection(context.Background(), "generated/"))
	mu.Lock()
	defer mu.Unlock()
	require.Empty(t, objects)
	require.Equal(t, []string{"PUT", "GET", "GET", "DELETE"}, calls)
}

func TestOSSAssetStorageDirectUploadPresignPutStatAndURL(t *testing.T) {
	var mu sync.Mutex
	type storedObj struct {
		data        []byte
		contentType string
		contentMD5  string
		etag        string
	}
	objects := map[string]storedObj{}
	const secret = "synthetic-oss-secret"
	var seenPutHeaders http.Header
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		require.Equal(t, http.MethodPut, r.Method)
		require.NotContains(t, r.URL.String(), secret)
		require.NotEmpty(t, r.URL.Query().Get("x-oss-signature"))
		seenPutHeaders = r.Header.Clone()
		body, err := io.ReadAll(r.Body)
		require.NoError(t, err)
		sum := md5.Sum(body)
		objects[r.URL.Path] = storedObj{
			data:        body,
			contentType: r.Header.Get("Content-Type"),
			contentMD5:  base64.StdEncoding.EncodeToString(sum[:]),
			etag:        hex.EncodeToString(sum[:]),
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer up.Close()
	down := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		obj, ok := objects[r.URL.Path]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", obj.contentType)
		w.Header().Set("Content-Length", strconv.Itoa(len(obj.data)))
		w.Header().Set("Content-Md5", obj.contentMD5)
		w.Header().Set("ETag", `"`+obj.etag+`"`)
		if r.Method == http.MethodHead {
			w.WriteHeader(http.StatusOK)
			return
		}
		if r.Method == http.MethodGet {
			_, _ = w.Write(obj.data)
			return
		}
		w.WriteHeader(http.StatusMethodNotAllowed)
	}))
	defer down.Close()

	storage := NewOSSAssetStorage(service.DoneBotStoragePolicy{
		Driver:   "oss",
		TTLHours: 4,
		OSS: service.DoneBotStorageS3{
			Endpoint:         up.URL,
			DownloadEndpoint: down.URL,
			Region:           "cn-hangzhou",
			Bucket:           "fixture-bucket",
			AccessKeyID:      "synthetic-oss-key",
			SecretAccessKey:  secret,
		},
	}, func(c *oss.Config) { c.WithUsePathStyle(true).WithRetryMaxAttempts(1) })

	payload := []byte("oss-direct-video-bytes")
	sum := md5.Sum(payload)
	contentMD5 := base64.StdEncoding.EncodeToString(sum[:])

	_, err := storage.StatObject(context.Background(), "upload/direct/ab/missing.mp4")
	require.ErrorIs(t, err, service.ErrAssetNotFound)

	presigned, err := storage.PresignPut(context.Background(), "upload/direct/ab/sample.mp4", "video/mp4", contentMD5, 10*time.Minute)
	require.NoError(t, err)
	require.Equal(t, http.MethodPut, presigned.Method)
	require.NotContains(t, presigned.URL, secret)
	require.Equal(t, "video/mp4", presigned.Headers["Content-Type"])
	require.Equal(t, contentMD5, presigned.Headers["Content-MD5"])

	req, err := http.NewRequest(presigned.Method, presigned.URL, strings.NewReader(string(payload)))
	require.NoError(t, err)
	for k, v := range presigned.Headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	require.Equal(t, http.StatusOK, resp.StatusCode)
	require.NoError(t, resp.Body.Close())
	require.Equal(t, "video/mp4", seenPutHeaders.Get("Content-Type"))
	require.Equal(t, contentMD5, seenPutHeaders.Get("Content-MD5"))

	meta, err := storage.StatObject(context.Background(), "upload/direct/ab/sample.mp4")
	require.NoError(t, err)
	require.Equal(t, int64(len(payload)), meta.Size)
	require.Equal(t, "video/mp4", meta.ContentType)
	require.Equal(t, contentMD5, meta.ContentMD5)
	require.Equal(t, hex.EncodeToString(sum[:]), meta.ETag)

	readURL, err := storage.ObjectURL(context.Background(), "upload/direct/ab/sample.mp4")
	require.NoError(t, err)
	require.True(t, strings.HasPrefix(readURL, down.URL))
	getResp, err := http.Get(readURL)
	require.NoError(t, err)
	got, err := io.ReadAll(getResp.Body)
	require.NoError(t, err)
	require.NoError(t, getResp.Body.Close())
	require.Equal(t, payload, got)
}
