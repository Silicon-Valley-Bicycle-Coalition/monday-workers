-- The template, its published versions, the shared draft and the images a template may use
-- (#317). Version 1 is config/template.default.json; src/store.test.ts holds the two equal.

CREATE TABLE template_versions (
  version INTEGER PRIMARY KEY,
  template TEXT NOT NULL,
  published_by TEXT NOT NULL,
  published_at TEXT NOT NULL,
  restored_from INTEGER
);

-- One shared draft. revision is bumped on every save, so a save made from a stale load is refused.
CREATE TABLE template_draft (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  template TEXT NOT NULL,
  base_version INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE images (
  key TEXT PRIMARY KEY,
  url TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('banner', 'logo')),
  content_type TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  bytes INTEGER,
  uploaded_by TEXT NOT NULL,
  uploaded_at TEXT NOT NULL
);

INSERT INTO template_versions (version, template, published_by, published_at, restored_from)
VALUES (1, '{"orgName":"Silicon Valley Bicycle Coalition","website":{"label":"bikesiliconvalley.org","url":"https://bikesiliconvalley.org"},"socials":[{"label":"Instagram @bikesiliconvalley","url":"https://www.instagram.com/bikesiliconvalley"}],"logo":{"url":"https://images.bikesiliconvalley.org/email/signature-logo-28ad5fb8d8d72247.png","width":158,"height":69,"alt":"Silicon Valley Bicycle Coalition"},"campaign":{"enabled":true,"url":"https://bikesiliconvalley.org/yearend","bannerUrl":"https://images.bikesiliconvalley.org/email/signature-donate-eoy-2026-4b569359358487ba.png","bannerWidth":300,"bannerHeight":197,"bannerAlt":"Donate today: support SVBC''s end-of-year campaign","cta":"Donate to help us reach our end-of-year goals!","endsOn":null}}', 'seed', '2026-12-08T00:00:00Z', NULL);

INSERT INTO images (key, url, kind, content_type, width, height, bytes, uploaded_by, uploaded_at) VALUES
  ('email/signature-logo-28ad5fb8d8d72247.png', 'https://images.bikesiliconvalley.org/email/signature-logo-28ad5fb8d8d72247.png', 'logo', 'image/png', 316, 138, NULL, 'seed', '2026-12-08T00:00:00Z'),
  ('email/signature-donate-eoy-2026-4b569359358487ba.png', 'https://images.bikesiliconvalley.org/email/signature-donate-eoy-2026-4b569359358487ba.png', 'banner', 'image/png', 812, 533, NULL, 'seed', '2026-12-08T00:00:00Z');
