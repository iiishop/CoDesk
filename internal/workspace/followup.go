package workspace

func (s *Service) ProposeChange(operationID string, change AssignmentChange, evidence string) (Batch, error) {
	return Batch{}, ErrConflict
}
func (s *Service) RecheckAssignment(operationID, batchID string, rev int64, digest string) (Batch, error) {
	return Batch{}, ErrConflict
}
func (s *Service) QueryAssignments(query, day string) ([]AssignmentDetail, error) {
	return nil, ErrConflict
}
