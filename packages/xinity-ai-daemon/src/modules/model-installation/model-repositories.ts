import type { ExtraRepositoryFields } from "common-env/model-catalog";

export type ModelRepository = { repository: string; revision?: string; downloadFilter: string[] };

export function repositoriesOf(entry: {
  engineSpecifier: string;
  revision?: string;
  downloadFilter?: string[];
  extraRepositories: ExtraRepositoryFields[];
}): ModelRepository[] {
  const { engineSpecifier, revision, downloadFilter = [], extraRepositories } = entry;
  return [{ repository: engineSpecifier, revision, downloadFilter }, ...extraRepositories];
}
