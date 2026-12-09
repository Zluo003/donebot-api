package service

import (
	"context"
	"crypto/md5"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/Wei-Shaw/sub2api/internal/config"
	infraerrors "github.com/Wei-Shaw/sub2api/internal/pkg/errors"
	"github.com/stretchr/testify/require"
)

type directUploadTestStorage struct {
	kind     string
	objects  map[string]UploadedObjectMeta
	deleted  []string
	urlCount int
}

func (s *directUploadTestStorage) Kind() string { return s.kind }
func (s *directUploadTestStorage) Save(_ context.Context, key, contentType string, data []byte) (string, error) {
	sum := md5.Sum(data)
	s.objects[key] = UploadedObjectMeta{Size: int64(len(data)), ContentType: contentType, ContentMD5: base64.StdEncoding.EncodeToString(sum[:])}
	return "https://storage.example/" + key, nil
}
func (s *directUploadTestStorage) Delete(_ context.Context, key string) error {
	s.deleted = append(s.deleted, key)
	delete(s.objects, key)
	return nil
}
func (s *directUploadTestStorage) PresignPut(_ context.Context, key, contentType, contentMD5 string, _ time.Duration) (*DirectUploadPresign, error) {
	return &DirectUploadPresign{
		Method:  http.MethodPut,
		URL:     "https://upload-" + s.kind + ".example/" + key + "?sig=put",
		Headers: map[string]string{"Content-Type": contentType, "Content-MD5": contentMD5},
	}, nil
}
func (s *directUploadTestStorage) StatObject(_ context.Context, key string) (*UploadedObjectMeta, error) {
	meta, ok := s.objects[key]
	if !ok {
		return nil, ErrAssetNotFound
	}
	return &meta, nil
}
func (s *directUploadTestStorage) ObjectURL(_ context.Context, key string) (string, error) {
	s.urlCount++
	return fmt.Sprintf("https://download-%s.example/%s?sig=%d", s.kind, key, s.urlCount), nil
}

type directUploadRetentionRepo struct {
	*assetTestRepo
}

func (r *directUploadRetentionRepo) GetByPurposeSHA256(_ context.Context, purpose, hash string) (*GatewayAsset, error) {
	for _, a := range r.rows {
		if a.Purpose == purpose && a.SHA256 == hash {
			return a, nil
		}
	}
	return nil, ErrAssetNotFound
}
func (r *directUploadRetentionRepo) ListOldest(_ context.Context, purpose string, limit int) ([]GatewayAsset, error) {
	var out []GatewayAsset
	for _, a := range r.rows {
		if a.Purpose == purpose {
			out = append(out, *a)
			if len(out) >= limit {
				break
			}
		}
	}
	return out, nil
}
func (r *directUploadRetentionRepo) StorageUsage(_ context.Context, purpose string) (int64, int64, error) {
	var size, count int64
	for _, a := range r.rows {
		if a.Purpose == purpose {
			size += a.Size
			count++
		}
	}
	return size, count, nil
}

type directUploadSettingRepoStub struct {
	SettingRepository
	raw string
}

func (r *directUploadSettingRepoStub) GetValue(_ context.Context, key string) (string, error) {
	if key == settingKeyDoneBotStorage && r.raw != "" {
		return r.raw, nil
	}
	return "", ErrSettingNotFound
}

func testDirectUploadInput(data []byte, mimeType string) DirectUploadPrepareInput {
	sha := sha256.Sum256(data)
	sum := md5.Sum(data)
	return DirectUploadPrepareInput{
		SHA256:     hex.EncodeToString(sha[:]),
		ContentMD5: base64.StdEncoding.EncodeToString(sum[:]),
		Size:       int64(len(data)),
		MIME:       mimeType,
		Filename:   "clip.mp4",
	}
}

func TestAssetDirectUploadLocalFallsBackToGatewayMode(t *testing.T) {
	repo := &assetTestRepo{rows: map[string]*GatewayAsset{}, owners: map[string]map[int64]bool{}}
	cfg := &config.Config{DoneBot: config.DoneBotConfig{Enabled: true}, AssetStorage: config.AssetStorageConfig{TTLHours: 24, MaxBytes: 1024}}
	cfg.JWT.Secret = "direct-upload-secret"
	svc := NewAssetService(repo, &assetTestStorage{}, cfg)

	res, err := svc.PrepareDirectUpload(context.Background(), 7, testDirectUploadInput([]byte("hello"), "image/png"), "")
	require.NoError(t, err)
	require.Equal(t, "gateway", res.Mode)
	require.Empty(t, res.UploadURL)
}

func TestAssetDirectUploadOSSAndS3LifecycleTenantIsolationAndValidation(t *testing.T) {
	for _, driver := range []string{"oss", "s3"} {
		t.Run(driver, func(t *testing.T) {
			now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
			repo := &directUploadRetentionRepo{assetTestRepo: &assetTestRepo{rows: map[string]*GatewayAsset{}, owners: map[string]map[int64]bool{}}}
			store := &directUploadTestStorage{kind: driver, objects: map[string]UploadedObjectMeta{}}
			cfg := &config.Config{DoneBot: config.DoneBotConfig{Enabled: true}, AssetStorage: config.AssetStorageConfig{TTLHours: 24, MaxBytes: 1024}}
			cfg.JWT.Secret = "direct-upload-secret"
			svc := NewAssetService(repo, store, cfg)
			svc.now = func() time.Time { return now }

			payload := []byte("synthetic-video-payload")
			input := testDirectUploadInput(payload, "video/mp4")

			// Oversize rejected before presign
			over := input
			over.Size = 2048
			_, err := svc.PrepareDirectUpload(context.Background(), 10, over, "")
			require.ErrorIs(t, err, ErrAssetTooLarge)

			// 1. Prepare direct upload for owner 10
			prep, err := svc.PrepareDirectUpload(context.Background(), 10, input, "")
			require.NoError(t, err)
			require.Equal(t, "direct", prep.Mode)
			require.Equal(t, http.MethodPut, prep.Method)
			require.Contains(t, prep.UploadURL, ".mp4")
			require.Equal(t, "video/mp4", prep.Headers["Content-Type"])
			require.Equal(t, input.ContentMD5, prep.Headers["Content-MD5"])

			// Complete before object exists -> 400 ASSET_UPLOAD_INCOMPLETE
			_, err = svc.CompleteDirectUpload(context.Background(), 10, prep.UploadToken, "")
			require.Error(t, err)
			require.Equal(t, "ASSET_UPLOAD_INCOMPLETE", infraerrors.Reason(err))

			// Cross-owner complete rejected
			_, err = svc.CompleteDirectUpload(context.Background(), 20, prep.UploadToken, "")
			require.ErrorIs(t, err, ErrAssetTokenInvalid)

			// Tampered token rejected
			_, err = svc.CompleteDirectUpload(context.Background(), 10, prep.UploadToken+"x", "")
			require.ErrorIs(t, err, ErrAssetTokenInvalid)

			// Simulate client PUT with mismatched size -> object deleted & rejected
			claims, err := svc.verifyDirectUploadToken(prep.UploadToken)
			require.NoError(t, err)
			store.objects[claims.ObjectKey] = UploadedObjectMeta{Size: int64(len(payload) + 5), ContentType: "video/mp4", ContentMD5: input.ContentMD5}
			_, err = svc.CompleteDirectUpload(context.Background(), 10, prep.UploadToken, "")
			require.Error(t, err)
			require.Equal(t, "ASSET_UPLOAD_MISMATCH", infraerrors.Reason(err))
			require.Contains(t, store.deleted, claims.ObjectKey)

			// Simulate client PUT with mismatched MD5 -> object deleted & rejected
			store.deleted = nil
			store.objects[claims.ObjectKey] = UploadedObjectMeta{Size: int64(len(payload)), ContentType: "video/mp4", ContentMD5: base64.StdEncoding.EncodeToString(make([]byte, 16))}
			_, err = svc.CompleteDirectUpload(context.Background(), 10, prep.UploadToken, "")
			require.Error(t, err)
			require.Equal(t, "ASSET_UPLOAD_MISMATCH", infraerrors.Reason(err))
			require.Contains(t, store.deleted, claims.ObjectKey)

			// Simulate valid client PUT -> complete succeeds
			store.objects[claims.ObjectKey] = UploadedObjectMeta{Size: int64(len(payload)), ContentType: "video/mp4", ContentMD5: input.ContentMD5}
			asset, err := svc.CompleteDirectUpload(context.Background(), 10, prep.UploadToken, "")
			require.NoError(t, err)
			require.True(t, strings.HasPrefix(asset.ID, "ast_"))
			require.Equal(t, driver, asset.Storage)
			require.Equal(t, "video/mp4", asset.MIME)
			require.Equal(t, int64(len(payload)), asset.Size)
			require.Contains(t, asset.URL, "https://download-"+driver+".example/")
			require.NotEqual(t, input.SHA256, asset.SHA256, "direct upload must scope digest per owner to block cross-tenant hash poisoning")

			// Idempotent retry of complete returns the same asset
			retryAsset, err := svc.CompleteDirectUpload(context.Background(), 10, prep.UploadToken, "")
			require.NoError(t, err)
			require.Equal(t, asset.ID, retryAsset.ID)
			require.True(t, retryAsset.Deduplicated)

			// Same owner preparing same file gets mode="ready" with refreshed URL
			ready, err := svc.PrepareDirectUpload(context.Background(), 10, input, "")
			require.NoError(t, err)
			require.Equal(t, "ready", ready.Mode)
			require.NotNil(t, ready.Asset)
			require.Equal(t, asset.ID, ready.Asset.ID)
			require.True(t, ready.Asset.Deduplicated)
			require.NotEqual(t, asset.URL, ready.Asset.URL)

			// Different owner claiming identical SHA256 cannot access owner 10's asset and gets an isolated object key
			otherPrep, err := svc.PrepareDirectUpload(context.Background(), 20, input, "")
			require.NoError(t, err)
			require.Equal(t, "direct", otherPrep.Mode)
			otherClaims, err := svc.verifyDirectUploadToken(otherPrep.UploadToken)
			require.NoError(t, err)
			require.NotEqual(t, claims.ObjectKey, otherClaims.ObjectKey)
			require.NotEqual(t, claims.ScopedHash, otherClaims.ScopedHash)

			// Expired token rejected
			svc.now = func() time.Time { return now.Add(directUploadPresignTTL + time.Second) }
			_, err = svc.CompleteDirectUpload(context.Background(), 20, otherPrep.UploadToken, "")
			require.ErrorIs(t, err, ErrAssetTokenInvalid)
		})
	}
}

func TestDoneBotCatalogDirectAssetUploadFlagAndETag(t *testing.T) {
	makeStorage := func(driver string, enabled bool) *DoneBotStorageService {
		policies := DoneBotStoragePolicies{
			Upload: DoneBotStoragePolicy{
				Enabled:                 enabled,
				Driver:                  driver,
				LocalPath:               "data/assets",
				MaxStorageBytes:         1 << 30,
				TTLHours:                24,
				CleanupThresholdPercent: 90,
				MaxFileBytes:            10 << 20,
				OSS: DoneBotStorageS3{
					Endpoint:         "https://oss-cn-hangzhou.aliyuncs.com",
					DownloadEndpoint: "https://oss-cn-hangzhou.aliyuncs.com",
					Region:           "cn-hangzhou",
					Bucket:           "fixture-bucket",
					AccessKeyID:      "ak",
					SecretAccessKey:  "sk",
				},
				S3: DoneBotStorageS3{
					Endpoint:        "https://s3.example.com",
					Region:          "auto",
					Bucket:          "fixture-bucket",
					AccessKeyID:     "ak",
					SecretAccessKey: "sk",
				},
			},
		}
		raw, err := json.Marshal(policies)
		require.NoError(t, err)
		return NewDoneBotStorageService(&directUploadSettingRepoStub{raw: string(raw)}, nil, nil, nil, nil)
	}

	require.False(t, (&DoneBotCatalogService{storage: makeStorage("local", true)}).directAssetUploadEnabled(context.Background()))
	require.False(t, (&DoneBotCatalogService{storage: makeStorage("oss", false)}).directAssetUploadEnabled(context.Background()))
	require.True(t, (&DoneBotCatalogService{storage: makeStorage("oss", true)}).directAssetUploadEnabled(context.Background()))
	require.True(t, (&DoneBotCatalogService{storage: makeStorage("s3", true)}).directAssetUploadEnabled(context.Background()))

	group := &Group{ID: 7, Platform: PlatformOpenAI}
	catOff, err := buildDoneBotPublicCatalogWithOptions(group, 1, "inst-1", nil, nil, nil, nil, false)
	require.NoError(t, err)
	require.False(t, catOff.DirectAssetUpload)

	catOn, err := buildDoneBotPublicCatalogWithOptions(group, 1, "inst-1", nil, nil, nil, nil, true)
	require.NoError(t, err)
	require.True(t, catOn.DirectAssetUpload)
	require.NotEqual(t, catOff.ETag, catOn.ETag)
	require.NotEqual(t, catOff.CatalogVersion, catOn.CatalogVersion)
}
