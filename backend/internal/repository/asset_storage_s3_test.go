package repository

import (
	"context"
	"crypto/md5"
	"encoding/base64"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Wei-Shaw/sub2api/internal/config"
	"github.com/Wei-Shaw/sub2api/internal/service"
	"github.com/stretchr/testify/require"
)

func TestS3AssetStorageUsesExistingClientUploadPresignAndDelete(t *testing.T) {
	var mu sync.Mutex
	objects := map[string][]byte{}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Method {
		case http.MethodPut:
			data, err := io.ReadAll(r.Body)
			require.NoError(t, err)
			objects[r.URL.Path] = data
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			_, _ = w.Write(objects[r.URL.Path])
		case http.MethodDelete:
			delete(objects, r.URL.Path)
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer upstream.Close()
	cfg := &config.Config{AssetStorage: config.AssetStorageConfig{Driver: "s3", TTLHours: 24, S3: config.ImageStorageConfig{Endpoint: upstream.URL, Region: "auto", Bucket: "assets", AccessKeyID: "fixture-access", SecretAccessKey: "fixture-secret", ForcePathStyle: true}}}
	storage, err := ProvideAssetStorage(cfg)
	require.NoError(t, err)
	require.Equal(t, "s3", storage.Kind())
	downloadURL, err := storage.Save(context.Background(), "ab/ref.png", "image/png", []byte("test-image"))
	require.NoError(t, err)
	require.True(t, strings.Contains(downloadURL, "X-Amz-Signature="))
	response, err := http.Get(downloadURL)
	require.NoError(t, err)
	body, err := io.ReadAll(response.Body)
	require.NoError(t, err)
	require.NoError(t, response.Body.Close())
	require.Equal(t, "test-image", string(body))
	require.NoError(t, storage.Delete(context.Background(), "ab/ref.png"))
	mu.Lock()
	require.Empty(t, objects)
	mu.Unlock()
}

func TestS3AssetStorageDirectUploadPresignPutStatAndURL(t *testing.T) {
	var mu sync.Mutex
	type storedObj struct {
		data        []byte
		contentType string
		etag        string
	}
	objects := map[string]storedObj{}
	const secret = "fixture-secret"
	var seenHeaders http.Header
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Method {
		case http.MethodPut:
			require.NotContains(t, r.URL.String(), secret)
			require.NotEmpty(t, r.URL.Query().Get("X-Amz-Signature"))
			seenHeaders = r.Header.Clone()
			data, err := io.ReadAll(r.Body)
			require.NoError(t, err)
			sum := md5.Sum(data)
			objects[r.URL.Path] = storedObj{
				data:        data,
				contentType: r.Header.Get("Content-Type"),
				etag:        hex.EncodeToString(sum[:]),
			}
			w.WriteHeader(http.StatusOK)
		case http.MethodHead:
			obj, ok := objects[r.URL.Path]
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("Content-Type", obj.contentType)
			w.Header().Set("Content-Length", strconv.Itoa(len(obj.data)))
			w.Header().Set("ETag", `"`+obj.etag+`"`)
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			obj, ok := objects[r.URL.Path]
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			_, _ = w.Write(obj.data)
		case http.MethodDelete:
			delete(objects, r.URL.Path)
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer upstream.Close()

	rawStorage, err := NewS3ImageStorage(context.Background(), &config.ImageStorageConfig{
		Endpoint:        upstream.URL,
		Region:          "auto",
		Bucket:          "assets",
		AccessKeyID:     "fixture-access",
		SecretAccessKey: secret,
		ForcePathStyle:  true,
		PresignExpiry:   24,
	})
	require.NoError(t, err)
	storage := &S3AssetStorage{rawStorage}

	payload := []byte("s3-direct-image-bytes")
	sum := md5.Sum(payload)
	contentMD5 := base64.StdEncoding.EncodeToString(sum[:])

	_, err = storage.StatObject(context.Background(), "upload/direct/ab/missing.png")
	require.ErrorIs(t, err, service.ErrAssetNotFound)

	presigned, err := storage.PresignPut(context.Background(), "upload/direct/ab/pic.png", "image/png", contentMD5, 10*time.Minute)
	require.NoError(t, err)
	require.Equal(t, http.MethodPut, presigned.Method)
	require.Contains(t, presigned.URL, "X-Amz-Signature=")
	require.NotContains(t, presigned.URL, secret)

	req, err := http.NewRequest(presigned.Method, presigned.URL, strings.NewReader(string(payload)))
	require.NoError(t, err)
	for k, v := range presigned.Headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	require.Equal(t, http.StatusOK, resp.StatusCode)
	require.NoError(t, resp.Body.Close())
	require.Equal(t, "image/png", seenHeaders.Get("Content-Type"))
	require.Equal(t, contentMD5, seenHeaders.Get("Content-MD5"))

	meta, err := storage.StatObject(context.Background(), "upload/direct/ab/pic.png")
	require.NoError(t, err)
	require.Equal(t, int64(len(payload)), meta.Size)
	require.Equal(t, "image/png", meta.ContentType)
	require.Equal(t, hex.EncodeToString(sum[:]), meta.ETag)

	readURL, err := storage.ObjectURL(context.Background(), "upload/direct/ab/pic.png")
	require.NoError(t, err)
	require.Contains(t, readURL, "X-Amz-Signature=")
	getResp, err := http.Get(readURL)
	require.NoError(t, err)
	got, err := io.ReadAll(getResp.Body)
	require.NoError(t, err)
	require.NoError(t, getResp.Body.Close())
	require.Equal(t, payload, got)

	// PublicBaseURL returns direct public URL instead of presigned URL
	pubRaw, err := NewS3ImageStorage(context.Background(), &config.ImageStorageConfig{
		Endpoint:        upstream.URL,
		Region:          "auto",
		Bucket:          "assets",
		AccessKeyID:     "fixture-access",
		SecretAccessKey: secret,
		ForcePathStyle:  true,
		PublicBaseURL:   "https://cdn.example.com",
		PresignExpiry:   24,
	})
	require.NoError(t, err)
	pubURL, err := (&S3AssetStorage{pubRaw}).ObjectURL(context.Background(), "upload/direct/ab/pic.png")
	require.NoError(t, err)
	require.Equal(t, "https://cdn.example.com/upload/direct/ab/pic.png", pubURL)
}
