package workspace

import (
	"context"
	parser "github.com/iiishop/CoDesk/internal/extract"
)

func extract(ctx context.Context, ext string, data []byte) (string, string, error) {
	return parser.Run(ctx, ext, data)
}
