import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Two questions the compose sheet asks before it hands a text to the system
/// composer: which LeadFinder bridge line already talks to this number, and can
/// these files be sent through the API at all.
///
/// Neither sends anything. `route(for:)` only reads; the composer is still the
/// one that sends, and the line's Mac bridge does the actual texting.
///
/// A lookup that is slow must not hold up the composer, so it races the request
/// against 2.5 s — the same shape as `MessageComposer.market(for:)`. The answer
/// is cached in memory for a few minutes: a text to the same agent usually
/// follows the first one quickly (a preset's second message, a retry after
/// cancelling).
@MainActor
enum ConversationRouter {
    // MARK: - Which line already talks to this number

    /// The conversation a number belongs to, or nil when no line has texted
    /// them (or the lookup didn't answer in time — then the text goes out from
    /// the phone, as before).
    static func route(for phone: String) async -> ConversationRoute? {
        let key = cacheKey(phone)
        guard !key.isEmpty else { return nil }

        if let cached = cache[key], cached.expiresAt > Date() { return cached.route }

        let route = await lookup(phone)
        // A hit is worth keeping for a while; a miss may become a hit as soon
        // as a text is sent and the Mac ingests it, so it's only kept briefly.
        let lifetime = route == nil ? missLifetime : hitLifetime
        cache[key] = Entry(route: route, expiresAt: Date().addingTimeInterval(lifetime))
        return route
    }

    /// A route learned elsewhere (the compose sheet just sent through a line)
    /// can be put in the cache so the next number-check agrees with it.
    static func remember(_ route: ConversationRoute, for phone: String) {
        let key = cacheKey(phone)
        guard !key.isEmpty else { return }
        cache[key] = Entry(route: route, expiresAt: Date().addingTimeInterval(hitLifetime))
    }

    /// Forgets every cached answer. Not needed in normal use; a test or a
    /// "refresh" button can call it.
    static func clearCache() {
        cache.removeAll()
    }

    /// How long to wait for the server before treating the number as unknown.
    /// The composer has to open promptly; a check that doesn't answer is a
    /// check this phone can live without.
    private static let lookupSeconds = 2.5
    private static let hitLifetime: TimeInterval = 5 * 60
    private static let missLifetime: TimeInterval = 30

    private struct Entry {
        let route: ConversationRoute?
        let expiresAt: Date
    }

    private static var cache: [String: Entry] = [:]

    /// The request, raced against the timeout. Nil means unknown (no answer, a
    /// failed request, or no conversation), which lets the text through.
    private static func lookup(_ phone: String) async -> ConversationRoute? {
        await withTaskGroup(of: ConversationRoute?.self) { group in
            group.addTask {
                try? await APIClient.shared.conversationRoute(phone: phone)
            }
            group.addTask {
                try? await Task.sleep(for: .seconds(lookupSeconds))
                return nil
            }
            let first = await group.next() ?? nil
            group.cancelAll()
            return first
        }
    }

    /// The same number typed two ways is one cache entry: last ten digits, a
    /// leading country code dropped (as `MessageComposer` keys its confirmations).
    /// An email handle stays as typed, lowercased.
    private static func cacheKey(_ phone: String) -> String {
        let trimmed = phone.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.contains("@") else { return trimmed.lowercased() }
        let digits = trimmed.filter(\.isNumber)
        return digits.count == 11 && digits.hasPrefix("1") ? String(digits.dropFirst()) : digits
    }

    // MARK: - Attachments

    /// The API's share of a request: 3 MB of files once decoded, chosen to sit
    /// inside Vercel's ~4.5 MB body limit with base64 and JSON overhead on top.
    private static let maxAttachmentBytes = 3 * 1024 * 1024

    /// Turns files picked in the composer into the send body's attachments,
    /// keeping the decoded total at or under 3 MB:
    ///
    /// - Photos (JPEG, PNG, HEIC and anything else `public.image`) are
    ///   downscaled to at most 2048 px on the long side and re-encoded as JPEG,
    ///   trying lower quality — then smaller sizes — until they fit.
    /// - Everything else (a PDF price sheet, a vCard) is passed through
    ///   untouched; it can't be shrunk, so a file too big for the budget fails
    ///   the whole set.
    ///
    /// The photos share what the other files leave, so one small PDF doesn't
    /// starve them. Nil means the set can't be sent as-is; the composer should
    /// say so rather than post a request the server will reject.
    static func prepareAttachments(_ items: [MessageComposer.Attachment]) -> [UploadAttachment]? {
        guard !items.isEmpty else { return [] }

        let numbered = items.enumerated()
        let images = numbered.filter { isImage($0.element.typeIdentifier) }
        let files = numbered.filter { !isImage($0.element.typeIdentifier) }

        var uploads: [(index: Int, attachment: UploadAttachment)] = []
        var remaining = maxAttachmentBytes

        for (index, item) in files {
            guard item.data.count <= remaining else { return nil }
            remaining -= item.data.count
            uploads.append((index, UploadAttachment(
                name: item.filename,
                contentType: mimeType(item.typeIdentifier),
                data: item.data.base64EncodedString()
            )))
        }

        for (position, pair) in images.enumerated() {
            let budget = remaining / (images.count - position)
            guard let jpeg = shrink(pair.element.data, to: budget) else { return nil }
            remaining -= jpeg.count
            uploads.append((pair.offset, UploadAttachment(
                name: jpegName(pair.element.filename),
                contentType: "image/jpeg",
                data: jpeg.base64EncodedString()
            )))
        }

        return uploads.sorted { $0.index < $1.index }.map { $0.attachment }
    }

    /// Long side in pixels, largest first: 2048 is the cap, the smaller steps
    /// are only reached when the 2048 px JPEGs won't fit even at low quality.
    private static let dimensions = [2048, 1600, 1200, 900, 700]

    /// JPEG quality at each size, best first.
    private static let qualities = [0.8, 0.65, 0.5, 0.35, 0.25, 0.15]

    /// The largest JPEG for this photo that fits `limit`, or nil when even the
    /// smallest, worst-quality one doesn't.
    private static func shrink(_ data: Data, to limit: Int) -> Data? {
        guard limit > 0, !data.isEmpty,
              let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary)
        else { return nil }

        for dimension in dimensions {
            guard let image = thumbnail(source, maxPixel: dimension) else { continue }
            for quality in qualities {
                guard let jpeg = jpegData(image, quality: quality), jpeg.count <= limit else { continue }
                return jpeg
            }
        }
        return nil
    }

    private static func thumbnail(_ source: CGImageSource, maxPixel: Int) -> CGImage? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixel,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }

    private static func jpegData(_ image: CGImage, quality: Double) -> Data? {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(
            data,
            UTType.jpeg.identifier as CFString,
            1,
            nil
        ) else { return nil }
        CGImageDestinationAddImage(
            destination,
            image,
            [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary
        )
        guard CGImageDestinationFinalize(destination) else { return nil }
        return data as Data
    }

    /// A photo whatever its container: the app picks HEIC and PNG as readily as
    /// JPEG, and ImageIO can decode all three.
    private static func isImage(_ typeIdentifier: String) -> Bool {
        UTType(typeIdentifier)?.conforms(to: .image) ?? false
    }

    private static func mimeType(_ typeIdentifier: String) -> String? {
        UTType(typeIdentifier)?.preferredMIMEType
    }

    /// The re-encoded file's name: the same name, a .jpg extension, so the
    /// agent sees a sensible filename in Messages.
    private static func jpegName(_ filename: String) -> String {
        let base = (filename as NSString).deletingPathExtension
        return (base.isEmpty ? "photo" : base) + ".jpg"
    }
}
