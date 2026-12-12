package noderuntime

import (
	"net/http"
	"time"

	"github.com/iiishop/CoDesk/internal/transfer"
)

// Keep the updater's network policy separate. Apply the inactivity limit
// to both the checksum list and the archive, including unknown lengths.
func DownloadClient() *http.Client {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.ResponseHeaderTimeout = 30 * time.Second
	return &http.Client{Timeout: 15 * time.Minute, Transport: transfer.WithIdleTimeout(tr, time.Minute)}
}
