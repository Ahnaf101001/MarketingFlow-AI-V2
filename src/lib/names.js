// Blocks for finding duplicates among all customers of a shop (FR-MKT-LEAD-03): the first three letters of every part of the name.
// Two people are only compared when they share a block, so the search reads every customer without a limit and stays fast.
const HONORIFIC = /^(md|mr|mrs|ms|mohammad|muhammad|mohammed|mst|sk|sheikh|dr)$/;
const nameKeysOf = (name) => [...new Set(String(name || "").toLowerCase().normalize("NFKC").split(/[^\p{L}\p{M}\p{N}]+/u).filter((w) => [...w].length > 1 && !HONORIFIC.test(w)).map((w) => [...w].slice(0, 3).join("")))].slice(0, 6);

// Mongoose hooks: the blocks follow every change of the name
function nameBlocks(schema) {
  schema.pre("save", function keys() { if (this.isModified("name") || !this.nameKeys?.length) this.nameKeys = nameKeysOf(this.name); });
  schema.pre(["updateOne", "updateMany", "findOneAndUpdate"], function keys() {
    const u = this.getUpdate();
    if (!u || Array.isArray(u)) return;
    const name = u.$set && "name" in u.$set ? u.$set.name : u.name;
    if (name === undefined) return;
    if (u.$set) u.$set.nameKeys = nameKeysOf(name); else u.nameKeys = nameKeysOf(name);
  });
}

module.exports = { nameKeysOf, nameBlocks };
