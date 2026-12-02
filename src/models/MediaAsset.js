// A photo or video for ONE post, kept only until it is sent to Facebook / Instagram (services/tempMedia.js)
const { mongoose, Schema, newId, options } = require("./_base");

const mediaAssetSchema = new Schema(
  {
    _id: { type: String, default: newId },
    organizationId: { type: String, required: true },
    name: String,
    kind: { type: String, default: "image" }, // image | video
    mimeType: String,
    size: Number,
    width: { type: Number, default: 0 },
    height: { type: Number, default: 0 },
    durationSec: { type: Number, default: null },
    file: String, // file name inside /uploads
    url: { type: String, required: true }, // "/uploads/abc.jpg"
  },
  options
);
mediaAssetSchema.index({ organizationId: 1, createdAt: -1 });

module.exports = mongoose.model("MediaAsset", mediaAssetSchema);
