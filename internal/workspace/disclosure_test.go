package workspace

import (
	"reflect"
	"testing"
)

func TestDisclosureContract(t *testing.T) {
	for _, name := range []string{"AccessCatalog", "SuggestScope", "PreviewAccess", "ConfirmAccess", "GenerateReport", "ViewReport", "ExportReport"} {
		if _, ok := reflect.TypeOf((*Agent)(nil)).MethodByName(name); !ok {
			t.Errorf("missing desktop action %s", name)
		}
	}
}
