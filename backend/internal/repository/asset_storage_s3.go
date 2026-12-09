package repository

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/Wei-Shaw/sub2api/internal/service"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

// S3AssetStorage reuses the existing S3 client, upload and presign behavior.
type S3AssetStorage struct{ *S3ImageStorage }

var _ service.DirectUploadAssetStorage = (*S3AssetStorage)(nil)

func (*S3AssetStorage) Kind() string { return "s3" }
func (s *S3AssetStorage) Open(ctx context.Context, key string) (io.ReadCloser, error) {
	if s == nil || s.S3ImageStorage == nil || s.client == nil {
		return nil, fmt.Errorf("S3 asset storage is unavailable")
	}
	result, err := s.client.GetObject(ctx, &s3.GetObjectInput{Bucket: &s.bucket, Key: &key})
	if err != nil {
		return nil, fmt.Errorf("S3 GetObject: %w", err)
	}
	if result.Body == nil {
		return nil, fmt.Errorf("S3 GetObject returned an empty body")
	}
	return result.Body, nil
}

func (s *S3AssetStorage) PresignPut(ctx context.Context, key, contentType, contentMD5 string, expires time.Duration) (*service.DirectUploadPresign, error) {
	if s == nil || s.S3ImageStorage == nil || s.client == nil {
		return nil, fmt.Errorf("S3 asset storage is unavailable")
	}
	if expires <= 0 {
		expires = 15 * time.Minute
	}
	input := &s3.PutObjectInput{
		Bucket:      &s.bucket,
		Key:         &key,
		ContentType: &contentType,
	}
	if contentMD5 != "" {
		input.ContentMD5 = &contentMD5
	}
	presignClient := s3.NewPresignClient(s.client)
	res, err := presignClient.PresignPutObject(ctx, input, s3.WithPresignExpires(expires))
	if err != nil {
		return nil, fmt.Errorf("S3 presign put: %w", err)
	}
	signed := make(map[string]string, len(res.SignedHeader))
	for k, values := range res.SignedHeader {
		if len(values) > 0 {
			signed[k] = values[0]
		}
	}
	return &service.DirectUploadPresign{
		Method:  http.MethodPut,
		URL:     res.URL,
		Headers: normalizeDirectUploadHeaders(signed, contentType, contentMD5),
	}, nil
}

func (s *S3AssetStorage) StatObject(ctx context.Context, key string) (*service.UploadedObjectMeta, error) {
	if s == nil || s.S3ImageStorage == nil || s.client == nil {
		return nil, fmt.Errorf("S3 asset storage is unavailable")
	}
	out, err := s.client.HeadObject(ctx, &s3.HeadObjectInput{Bucket: &s.bucket, Key: &key})
	if err != nil {
		var respErr interface{ HTTPStatusCode() int }
		if errors.As(err, &respErr) && respErr.HTTPStatusCode() == http.StatusNotFound {
			return nil, service.ErrAssetNotFound
		}
		return nil, fmt.Errorf("S3 HeadObject: %w", err)
	}
	var size int64
	if out.ContentLength != nil {
		size = *out.ContentLength
	}
	contentType := ""
	if out.ContentType != nil {
		contentType = strings.TrimSpace(*out.ContentType)
	}
	etag := ""
	if out.ETag != nil {
		etag = strings.Trim(strings.TrimSpace(*out.ETag), "\"")
	}
	return &service.UploadedObjectMeta{
		Size:        size,
		ContentType: contentType,
		ETag:        etag,
	}, nil
}

func (s *S3AssetStorage) Delete(ctx context.Context, key string) error {
	_, err := s.client.DeleteObject(ctx, &s3.DeleteObjectInput{Bucket: &s.bucket, Key: &key})
	if err != nil {
		return fmt.Errorf("S3 DeleteObject: %w", err)
	}
	return nil
}
