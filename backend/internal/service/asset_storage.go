package service

import (
	"context"
	"io"
	"time"
)

type AssetStorage interface {
	Save(context.Context, string, string, []byte) (string, error)
	Delete(context.Context, string) error
	Kind() string
}

type DirectUploadPresign struct {
	Method  string            `json:"method"`
	URL     string            `json:"upload_url"`
	Headers map[string]string `json:"headers,omitempty"`
}

type UploadedObjectMeta struct {
	Size        int64
	ContentType string
	ETag        string
	ContentMD5  string
}

type DirectUploadAssetStorage interface {
	AssetStorage
	PresignPut(ctx context.Context, key, contentType, contentMD5 string, expires time.Duration) (*DirectUploadPresign, error)
	StatObject(ctx context.Context, key string) (*UploadedObjectMeta, error)
	ObjectURL(ctx context.Context, key string) (string, error)
}

type StorageConnectivityTester interface {
	TestConnection(context.Context, string) error
}

type StreamingAssetStorage interface {
	SaveStream(context.Context, string, string, io.Reader, int64) (string, error)
}

type LocalAssetReader interface {
	Open(context.Context, string) (io.ReadCloser, error)
}

type AssetReader interface {
	Open(context.Context, string) (io.ReadCloser, error)
}

// AssetStorageResolver lets retained objects keep using their original driver
// after the operator changes the default storage for new uploads.
type AssetStorageResolver interface {
	ForKind(string) (AssetStorage, bool)
}

type assetOwnerKey struct{}

func WithAssetOwnerKeyID(ctx context.Context, id int64) context.Context {
	return context.WithValue(ctx, assetOwnerKey{}, id)
}
