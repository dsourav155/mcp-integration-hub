# Test fixtures

Every file here is **invented**. Nothing is copied from a real API response, and nothing contains
personal data. People, repos and sites use made-up names and reserved domains (`example.com`,
`example.org`, `example.net`).

| Folder    | Shape of                                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `github/` | GitHub REST `GET /repos/{owner}/{repo}/issues` pages (an issue, a pull request) and a single issue                             |
| `gcal/`   | Google Calendar `events.list` pages: a first page with `nextPageToken`, a last page with `nextSyncToken` and a cancelled event |
| `crawl/`  | An RSS 2.0 feed, an Atom feed, a `robots.txt` and an HTML page                                                                 |
