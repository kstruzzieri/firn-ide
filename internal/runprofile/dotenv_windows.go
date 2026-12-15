package runprofile

import (
	"context"
	"io"
	"os"
)

func openEnvFile(_ context.Context, path string) (io.ReadCloser, error) {
	return os.Open(path)
}
