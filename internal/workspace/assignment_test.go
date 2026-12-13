package workspace

import (
	"reflect"
	"testing"
)

func TestAssignmentContract(t *testing.T) {
	for typ, names := range map[reflect.Type][]string{
		reflect.TypeOf((*Agent)(nil)):   {"RecordAssignment", "SuggestAssignment"},
		reflect.TypeOf((*Service)(nil)): {"EditAssignment", "AssignmentDetails", "CheckAssignment"},
	} {
		for _, name := range names {
			if _, ok := typ.MethodByName(name); !ok {
				t.Errorf("missing %s", name)
			}
		}
	}
}
