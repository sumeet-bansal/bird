/** The two pages of the account's home timeline. The values name each page's records in the store. */
export enum HomePage {
  ForYou = "for-you",
  Following = "following",
}

/** For each page, the minutes between two reads of it by `bird sync timelines`. */
export type ReadIntervals = Record<HomePage, number>;

/** The page's name as Twitter shows it. */
export function homePageTitle(page: HomePage): string {
  switch (page) {
    case HomePage.ForYou:
      return "For You";
    case HomePage.Following:
      return "Following";
  }
}

/** The GraphQL operation that reads the page. */
export function homeOperation(page: HomePage): "HomeTimeline" | "HomeLatestTimeline" {
  switch (page) {
    case HomePage.ForYou:
      return "HomeTimeline";
    case HomePage.Following:
      return "HomeLatestTimeline";
  }
}
