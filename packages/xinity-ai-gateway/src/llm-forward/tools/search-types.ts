export type SearchResult = {
  title: string;
  url: string;
  content?: string;
};

export type SearchProvider = {
  search(query: string, maxResults: number, signal?: AbortSignal): Promise<SearchResult[]>;
};
