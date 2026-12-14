package workspace

import "testing"

func TestR4Legacy(t *testing.T) {
	for _, name := range []string{"陈工", "周工", "王工"} {
		t.Run(name, func(t *testing.T) { checkLegacyAlias(t, name) })
	}
}
