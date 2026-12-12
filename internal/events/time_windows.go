package events

import (
	"log"
	"time"

	"golang.org/x/sys/windows"
)

// time.Local caches the OS zone. Query the current effective bias on each
// wake, including after the user changes zones while CoDesk stays resident.
func wallClock() time.Time {
	var zone windows.Timezoneinformation
	mode, err := windows.GetTimeZoneInformation(&zone)
	if err != nil {
		log.Printf("local zone: %v", err)
		return time.Now()
	}
	offset := zone.Bias
	switch mode {
	case 1:
		offset += zone.StandardBias
	case 2:
		offset += zone.DaylightBias
	}
	return time.Now().In(time.FixedZone("local", -60*int(offset)))
}
