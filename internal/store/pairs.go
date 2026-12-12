package store

import (
	"context"
	"database/sql"
	"errors"
	"unicode"
	"unicode/utf8"
)

func HanPairs(text string) string {
	var b []byte
	var prev rune
	for _, r := range text {
		if !unicode.Is(unicode.Han, r) {
			prev = 0
			continue
		}
		if prev != 0 {
			if len(b) != 0 {
				b = append(b, ' ')
			}
			b = utf8.AppendRune(b, prev)
			b = utf8.AppendRune(b, r)
		}
		prev = r
	}
	return string(b)
}

func migratePairs(_ context.Context, tx *sql.Tx) error {
	if _, err := tx.Exec(`CREATE VIRTUAL TABLE business_pair USING fts5(kind UNINDEXED,id UNINDEXED,pairs,tokenize='unicode61');
 INSERT INTO business_pair(business_pair,rank) VALUES ('secure-delete',1)`); err != nil {
		return err
	}
	return RefreshPairs(tx, "", "")
}

func RefreshPairs(tx *sql.Tx, kind, id string) (err error) {
	where := ""
	var args []any
	if kind != "" {
		where = " WHERE kind=? AND id=?"
		args = []any{kind, id}
	}
	if _, err = tx.Exec("DELETE FROM business_pair"+where, args...); err != nil {
		return err
	}
	rows, err := tx.Query("SELECT kind,id,title,body FROM search_projection"+where, args...)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, rows.Close()) }()
	for rows.Next() {
		var k, i, title, body string
		if err = rows.Scan(&k, &i, &title, &body); err != nil {
			return err
		}
		if _, err = tx.Exec("INSERT INTO business_pair VALUES(?,?,?)", k, i, HanPairs(title)+" "+HanPairs(body)); err != nil {
			return err
		}
	}
	return rows.Err()
}
