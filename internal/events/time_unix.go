//go:build !windows

package events

import (
	"log"
	"os"
	"time"
)

func wallClock() time.Time {
	if _, override := os.LookupEnv("TZ"); override {
		return time.Now()
	}
	data, err := os.ReadFile("/etc/localtime")
	if err == nil {
		var loc *time.Location
		loc, err = time.LoadLocationFromTZData("local", data)
		if err == nil {
			return time.Now().In(loc)
		}
	}
	log.Printf("local zone: %v", err)
	return time.Now()
}
