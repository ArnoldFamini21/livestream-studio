export const EDIT_REVIEW_MAX_BYTES = 512 * 1024 * 1024;
export const EDIT_REVIEW_MAX_COMMENT_LENGTH = 600;

export interface EditReviewComment {
  id: string;
  name: string;
  text: string;
  atMs: number;
}

export interface EditReview {
  title: string;
  version: string;
  durationMs: number;
  comments: EditReviewComment[];
  playbackUrl: string;
}

export interface ManagedEditReview extends EditReview {
  id: string;
  access: string;
}
