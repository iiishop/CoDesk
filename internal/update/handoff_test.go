package update

import "testing"

func TestUpdateCachePath(t *testing.T) {
	const win, mac = "windows-x64", "macos-arm64"
	for _, tc := range []struct {
		name, platform, live, archive string
		reject                        bool
	}{
		{"cross-drive", win, `D:\CoDesk`, `C:\Users\user\AppData\Local\CoDesk\updates\pkg.zip`, false},
		{"same-drive", win, `C:\CoDesk`, `c:\Users\updates\pkg.zip`, false},
		{"sibling", win, `C:\CoDesk`, `C:\CoDesk-old\pkg.zip`, false},
		{"inside", win, `C:\CoDesk`, `c:\codesk\updates\pkg.zip`, true},
		{"equal", win, `C:\CoDesk`, `c:\CODESK`, true},
		{"clean", win, `C:\CoDesk`, `c:/apps/../codesk/updates/pkg.zip`, true},
		{"drive-relative", win, `C:\CoDesk`, `D:pkg.zip`, true},
		{"unc-other-share", win, `\\host\apps\CoDesk`, `\\host\cache\CoDesk\pkg.zip`, false},
		{"unc-same-share", win, `\\host\apps\CoDesk`, `\\HOST\APPS\codesk\pkg.zip`, true},
		{"unc-sibling", win, `\\host\apps\CoDesk`, `\\HOST\APPS\updates\pkg.zip`, false},
		{"unc-root", win, `\\host\apps\CoDesk`, `\\host\apps\..\CoDesk\pkg.zip`, true},
		{"unc-incomplete", win, `C:\CoDesk`, `\\host`, true},
		{"unix-inside", mac, "/Applications/CoDesk.app", "/Applications/CoDesk.app/updates/pkg.zip", true},
		{"unix-equal", mac, "/Applications/CoDesk.app", "/Applications/CoDesk.app", true},
		{"unix-outside", mac, "/Applications/CoDesk.app", "/Users/user/updates/pkg.zip", false},
		{"unix-clean", mac, "/Applications/CoDesk.app", "/Applications/CoDesk.app/../updates/pkg.zip", false},
		{"unix-case", mac, "/Applications/CoDesk.app", "/Applications/codesk.app/pkg.zip", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := validateCachePath(tc.platform, tc.live, tc.archive)
			if (err != nil) != tc.reject || err != nil && err.Error() != "update cache must be outside the application" {
				t.Fatalf("live=%q archive=%q reject=%v got %v", tc.live, tc.archive, tc.reject, err)
			}
		})
	}
}
