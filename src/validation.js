function isValidHttpUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function isValidObjectId(value) {
  return typeof value === "string" && /^[\da-f]{24}$/i.test(value);
}

function validateProductMedia(thumbnail, previewImages) {
  if (!isValidHttpUrl(thumbnail)) return "Thumbnail must be an HTTP or HTTPS URL";
  if (!Array.isArray(previewImages) || previewImages.length > 8) {
    return "Provide at most 8 preview image URLs";
  }
  if (previewImages.some((image) => !isValidHttpUrl(image))) {
    return "Preview images must be HTTP or HTTPS URLs";
  }
  return null;
}

function validateSellerApplication(input = {}) {
  if (!input || typeof input !== "object") input = {};
  const storeName = typeof input.storeName === "string" ? input.storeName.trim() : "";
  const storeDescription = typeof input.storeDescription === "string" ? input.storeDescription.trim() : "";
  if (!storeName || storeName.length > 100) {
    return { error: "Store name is required and must be under 100 characters" };
  }
  if (!storeDescription || storeDescription.length > 1000) {
    return { error: "Store description is required and must be under 1000 characters" };
  }
  return { data: { storeName, storeDescription } };
}

module.exports = { isValidHttpUrl, isValidObjectId, validateProductMedia, validateSellerApplication };
