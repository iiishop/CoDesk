package store

import "testing"

func TestObjectProjection(t *testing.T) {
	db, e := Open(t.Context(), ":memory:")
	if e != nil {
		t.Fatal(e)
	}
	defer db.Close()
	_, e = db.Exec("INSERT INTO document VALUES('d',1,0);UPDATE document SET deleted=1,revision=2 WHERE id='d'")
	if e != nil {
		t.Fatal(e)
	}
	var n int
	if e = db.QueryRow("SELECT count(*) FROM object_ref WHERE kind='document' AND id='d' AND deleted=1 AND head_rev=2").Scan(&n); e != nil || n != 1 {
		t.Fatal(n, e)
	}
}
