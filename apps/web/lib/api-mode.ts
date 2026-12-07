export const DEFAULT_FORMAL_API_URL = "http://localhost:3001/api/v1";
export const CONFIGURED_API_BASE_URL = process.env.NEXT_PUBLIC_API_BASE_URL?.trim();
export const MOCK_API_ENABLED =
  !CONFIGURED_API_BASE_URL && process.env.NEXT_PUBLIC_MOCK_API === "1";
