import { describe, expect, test } from "bun:test";
import { deriveMeshOverview, type MeshOverview } from "./node-mesh";

const both = (a: string, b: string) => [{ nodeId: a, peerId: b }, { nodeId: b, peerId: a }];
const members = (...ids: string[]) => ids.map((nodeId, i) => ({ nodeId, address: `10.0.0.${i + 1}` }));
const meshIds = (overview: MeshOverview) => overview.meshes.map(({ nodeIds }) => nodeIds).toSorted();

describe("deriveMeshOverview", () => {
  test("finds each set of members that all reach each other, sharing members where the sets overlap", () => {
    const overview = deriveMeshOverview(members("a", "b", "c", "d"), [...both("a", "b"), ...both("b", "c"), ...both("a", "c"), ...both("c", "d")]);
    expect(meshIds(overview)).toEqual([["a", "b", "c"], ["c", "d"]]);
  });

  test("builds one mesh from members that all reach each other", () => {
    const overview = deriveMeshOverview(members("a", "b", "c", "d"), [...both("a", "b"), ...both("a", "c"), ...both("a", "d"), ...both("b", "c"), ...both("b", "d"), ...both("c", "d")]);
    expect(meshIds(overview)).toEqual([["a", "b", "c", "d"]]);
  });

  test("builds no mesh across members that only reach each other through a third", () => {
    const overview = deriveMeshOverview(members("a", "b", "c", "d"), [...both("a", "b"), ...both("b", "c"), ...both("c", "d"), ...both("d", "a")]);
    expect(meshIds(overview)).toEqual([["a", "b"], ["a", "d"], ["b", "c"], ["c", "d"]]);
  });

  test("leaves a member that reaches no one out of every mesh", () => {
    const overview = deriveMeshOverview(members("a", "b", "c"), both("a", "b"));
    expect(meshIds(overview)).toEqual([["a", "b"]]);
  });

  test("shows a link reached from one side only, but builds no mesh on it", () => {
    const overview = deriveMeshOverview(members("a", "b"), [{ nodeId: "a", peerId: "b" }]);
    expect(overview.links).toEqual([{ nodeIds: ["a", "b"], mutual: false }]);
    expect(overview.meshes).toEqual([]);
  });

  test("ignores what a node that left the mesh last reported", () => {
    const overview = deriveMeshOverview(members("a", "b"), [...both("a", "b"), ...both("a", "gone")]);
    expect(overview.links).toEqual([{ nodeIds: ["a", "b"], mutual: true }]);
    expect(meshIds(overview)).toEqual([["a", "b"]]);
  });
});
