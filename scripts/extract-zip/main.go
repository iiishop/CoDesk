// Command extract-zip checks that a release artifact can be unpacked by the production updater.
package main

import (
	"context"
	"log"
	"os"

	"github.com/iiishop/CoDesk/internal/transfer"
)

func main() {
	if len(os.Args) != 3 {
		log.Fatal("usage: extract-zip ARCHIVE DESTINATION")
	}
	if err := transfer.ExtractZip(context.Background(), os.Args[1], os.Args[2]); err != nil {
		log.Fatal(err)
	}
	log.Printf("production updater extracted %s", os.Args[1])
}
