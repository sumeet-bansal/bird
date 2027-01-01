import { describe, expect, it } from "bun:test";
import { type ChatWords, readChatWords } from "../src/lib/store/grok-chats.js";

/** Who said what in a chat, from invented messages. */

const POST = "https://x.com/invented_author/status/1000000000000000001";
const OTHER = "https://x.com/someone_else/status/1000000000000000002";

function words(...messages: Array<[sender: string, message: string | null]>): ChatWords {
  return readChatWords({
    responses: messages.map(([sender, message]) => ({ sender, message })),
  });
}

describe("readChatWords", () => {
  it("tells the button's link, the owner's words and Grok's answers apart", () => {
    expect(
      words(
        ["human", POST],
        ["assistant", `An invented answer, which links ${OTHER}`],
        ["human", "but why does it hold?"],
        ["assistant", "An invented reason"],
      ),
    ).toEqual({
      postId: "1000000000000000001",
      typed: ["but why does it hold?"],
      answers: [`An invented answer, which links ${OTHER}`, "An invented reason"],
    });
  });

  it.each([
    ["a question with the post's link", `is this so?\n${POST}?s=20`, ["is this so?"]],
    ["the post's link in X's own form", "https://x.com/i/status/1000000000000000001", []],
    ["the link to a picture in it", `${POST}/photo/1`, []],
  ])("reads a first message that is %s", (_name, first, typed) => {
    expect(words(["human", first])).toMatchObject({ postId: "1000000000000000001", typed });
  });

  it.each([
    ["has no link", "what is a monad?"],
    ["links to two posts", `compare ${POST} and ${OTHER}`],
    ["links elsewhere", "summarize https://example.com/status/1000000000000000001"],
  ])("names no post when the first message %s, and keeps its words whole", (_name, first) => {
    expect(words(["human", first])).toMatchObject({ postId: undefined, typed: [first] });
  });

  it("never takes the post from a later message or from Grok", () => {
    expect(
      words(["assistant", POST], ["human", "what is a monad?"], ["human", `and ${POST}`]),
    ).toMatchObject({ postId: undefined, typed: ["what is a monad?", `and ${POST}`] });
    expect(words()).toEqual({ postId: undefined, typed: [], answers: [] });
  });
});
