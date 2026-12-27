/** 搜索结果统一结构：后续新增搜索源必须映射成该结构 */
export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

/** 搜索后端抽象接口：新增搜索源只需实现该接口并注册到 FusionSearch */
export interface SearchBackend {
  readonly name: string;
  search(query: string, limit: number): Promise<SearchResult[]>;
}
