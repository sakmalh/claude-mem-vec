/** S8: bounds applied at push time so the registry cannot be grown without limit. */
export const LIMITS = {
  bodyBytes: 512 * 1024,
  fileBytes: 2 * 1024 * 1024,
  totalBytes: 8 * 1024 * 1024,
  fileCount: 100,
  descriptionChars: 2000,
  retainedVersions: 20,
} as const;
