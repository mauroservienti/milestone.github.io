# Working on this repository

This is the source of [milestone.topics.it](https://milestone.topics.it), a Jekyll blog hosted on GitHub Pages from `main`. For the site structure, layouts, collections, and front matter of events, talks, and tags, see [docs/REPOSITORY_CONTEXT.md](docs/REPOSITORY_CONTEXT.md).

## Drafts and posts

- Drafts live in `_drafts/<slug>.md`. When a post gets its publish date, rename it to `_posts/YYYY-MM-DD-<slug>.md`.
- Front matter: `layout: post`, `title`, `author: Mauro Servienti`, `synopsis`, `header_image: /img/posts/<slug>/header.jpg` (always set), `tags` (existing tags in `_tags/`), and optionally `related` (post file names) and `resources` (Markdown links). Posts announcing a release or a new project also get `announcement: true`: it shows the Announcement badge and lists the post in the announcements archive.
- Placeholders and open decisions go in HTML comments, `<!-- TODO: ... -->`, never in Markdown blockquotes: HTML comments don't render on the site.
- Link to other posts with their full URL, `https://milestone.topics.it/YYYY/MM/DD/<slug>.html`. Older posts with a `category:` or `permalink:` in their front matter live elsewhere, for example `/soa-search/2019/05/15/...`: check the front matter before linking.

## Header images

- `img/posts/<slug>/header.jpg`, 1280x720. To resize on macOS: `sips --resampleWidth 1280`, then `sips --cropToHeightWidth 720 1280` (sips has no quality flag).
- Credit Unsplash photos at the end of the post, with the links from the photo page:

  ```html
  Photo by <a href="AUTHOR_URL">Author</a> on <a href="PHOTO_URL">Unsplash</a>
  ```

- The Optimize Images workflow pushes an "Optimize images [skip ci]" commit with the `.webp` version to the PR branch: pull before pushing again.

## Pull requests for articles

- Add the `Post` label. Posts announcing a release or a new project also get the `announcement` label, and `announcement: true` in the front matter.
- Title: `[Month Day] New post: <title>` once the publish date is set.
- The body is the PoA from [.github/pull_request_template.md](.github/pull_request_template.md), nested items included. Build it from the template, not from another PR. When editing a PR body, re-read it first and keep every box that's already ticked.

## Publish dates

- Two lanes: announcements (`announcement` label) and regular articles. Each lane gets at most one post a week; an announcement and an article can share a week, never a day.
- Pick the day at random among Tuesday, Wednesday, and Thursday. Never Monday or Friday, and not the same day every week.
- Skip holiday weeks: Christmas to Epiphany (January 6), Easter, August 15.

## Publishing

- GitHub Pages builds with `future: false`, so a future-dated post merged early isn't published by the merge itself.
- The Publish scheduled posts workflow runs daily (00:15 UTC, often delayed to the early morning) and requests a Pages build when a post is dated today. Merging early is fine: the post goes live on its date.
- For an immediate rebuild, push to `main` or run `gh api -X POST repos/mauroservienti/milestone.github.io/pages/builds`.

## Links

HyperHawk checks links on PRs and weekly. A 404 on a future-dated post URL is expected until the post goes live. A 404 on a past-dated URL is a real bug, usually a missing category in the path.
