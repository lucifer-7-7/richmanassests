-- Add video_on_request flag to properties table
-- Used to indicate video walkthrough available on request

ALTER TABLE properties
ADD COLUMN video_on_request BOOLEAN NOT NULL DEFAULT FALSE;

-- Optional: create an index if filtering by this flag
CREATE INDEX idx_properties_video_on_request ON properties(video_on_request);
