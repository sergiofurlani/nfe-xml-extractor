// useAuth is not used in this app.
// Authentication state is managed directly in App.tsx via localStorage + JWT.
export function useAuth() {
  return {
    user: null,
    loading: false,
    error: null,
    isAuthenticated: false,
    refresh: () => {},
    logout: async () => {},
  };
}
