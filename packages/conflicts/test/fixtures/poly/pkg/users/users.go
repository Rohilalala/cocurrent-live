package users

type User struct {
	ID    string
	Email string
}

// Lookup finds a user.
func Lookup(id string) (User, error) {
	return User{ID: id}, nil
}

type Store struct{}

func (s *Store) Get(id string) User {
	return User{ID: id}
}
