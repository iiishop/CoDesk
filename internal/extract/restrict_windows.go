package extract

import "github.com/iiishop/CoDesk/internal/childproc"

func restrict() error { return childproc.VerifyContainer() }
