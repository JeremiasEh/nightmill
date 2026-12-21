import { describe, expect, it } from "vitest";
import { modelInBody } from "./model.js";

describe("modelInBody", () => {
  const of = (text: string) => modelInBody(Buffer.from(text));

  it("reads the model of a request", () => {
    expect(of('{"model":"claude-opus-5-5","messages":[{"model":"x"}]}')).toBe("claude-opus-5-5");
    expect(of(' { "stream" : true , "model" : "gpt-x" } ')).toBe("gpt-x");
    expect(of('{"system":"a \\" \\\\ {[ \\"model\\": y","model":"m"}')).toBe("m");
  });

  it("names none for a body that is not one request", () => {
    expect(of('{"requests":[{"params":{"model":"x"}}]}')).toBeUndefined();
    expect(of('[{"model":"x"}]')).toBeUndefined();
    expect(of('{"model":""}')).toBeUndefined();
    expect(of('{"model":1}')).toBeUndefined();
    expect(of("not json")).toBeUndefined();
  });

  it("names none where the model is named twice, however it is written", () => {
    expect(of('{"model":"allowed","model":"other"}')).toBeUndefined();
    expect(of('{"mod\\u0065l":"other","model":"allowed"}')).toBeUndefined();
  });
});
