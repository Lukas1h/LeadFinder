import Foundation
import ImageIO
import SwiftUI

/// A small thread-safe LRU cache for decoded photos, keyed by URL and the
/// pixel budget they were decoded for. Decoded images are the biggest thing
/// the list screens hold; keeping one small rendition per display size stops a
/// 48 pt column thumbnail from retaining a card-size bitmap, and the LRU
/// evicts the oldest decodes when the cost limit is exceeded.
final class ImageMemoryCache: @unchecked Sendable {
    private struct Entry {
        let image: PlatformImage
        let cost: Int
        var lastUse: UInt64
    }

    private let lock = NSLock()
    private var entries: [String: Entry] = [:]
    private var clock: UInt64 = 0
    private var totalCost = 0
    private let costLimit: Int

    init(costLimit: Int) {
        self.costLimit = costLimit
    }

    func image(for key: String) -> PlatformImage? {
        lock.lock()
        defer { lock.unlock() }
        guard var entry = entries[key] else { return nil }
        clock &+= 1
        entry.lastUse = clock
        entries[key] = entry
        return entry.image
    }

    func set(_ image: PlatformImage, cost: Int, forKey key: String) {
        lock.lock()
        defer { lock.unlock() }
        if let old = entries.removeValue(forKey: key) { totalCost -= old.cost }
        clock &+= 1
        entries[key] = Entry(image: image, cost: cost, lastUse: clock)
        totalCost += cost
        while totalCost > costLimit, let oldest = entries.min(by: { $0.value.lastUse < $1.value.lastUse }) {
            entries.removeValue(forKey: oldest.key)
            totalCost -= oldest.value.cost
        }
    }
}

/// Listing photos, loaded once and kept per display size.
///
/// `AsyncImage` keeps nothing between appearances, so scrolling back up the
/// Leads list downloaded and decoded every photo again, and a full-size Zillow
/// photo (~500 KB, 1536 px) decoded on the main thread is what made the list
/// stutter. This downloads through a large disk cache, decodes off the main
/// thread at the pixel size the frame actually needs, and keeps decoded images
/// in an LRU memory cache keyed by URL + pixel budget, with one download per
/// URL + budget however many views ask for it.
actor ImagePipeline {
    static let shared = ImagePipeline()

    // Thread-safe (NSLock), so the synchronous memory check can skip the actor.
    private let memory = ImageMemoryCache(costLimit: 120 << 20)
    private var inFlight: [String: Task<PlatformImage?, Never>] = [:]
    private let session: URLSession = {
        let config = URLSessionConfiguration.default
        config.urlCache = URLCache(memoryCapacity: 32 << 20, diskCapacity: 300 << 20)
        config.requestCachePolicy = .returnCacheDataElseLoad
        // A stalled download should fail and be retried, not hold a blank frame for a minute.
        config.timeoutIntervalForRequest = 20
        return URLSession(configuration: config)
    }()

    private static func cacheKey(_ url: URL, pixels: Int) -> String {
        "\(url.absoluteString)#\(pixels)"
    }

    nonisolated func cached(_ url: URL, pixels: Int) -> PlatformImage? {
        memory.image(for: Self.cacheKey(url, pixels: pixels))
    }

    func image(for url: URL, pixels: Int) async -> PlatformImage? {
        let key = Self.cacheKey(url, pixels: pixels)
        if let hit = memory.image(for: key) { return hit }
        if let task = inFlight[key] { return await task.value }

        let session = self.session
        let task = Task<PlatformImage?, Never>.detached(priority: .userInitiated) {
            let request = URLRequest(url: url)
            guard let (data, response) = try? await session.data(for: request) else { return nil }
            if (response as? HTTPURLResponse)?.statusCode == 200,
               let image = PlatformImage.downsampling(data, maxPixel: CGFloat(pixels)) {
                return image
            }
            // The session hands back whatever is on disk without asking the
            // server again, so an error page left there would be this photo
            // forever. Drop it and let the next try go to the network.
            session.configuration.urlCache?.removeCachedResponse(for: request)
            return nil
        }
        inFlight[key] = task
        let image = await task.value
        inFlight[key] = nil
        if let image {
            let size = image.pixelSize
            let cost = Int(size.width * size.height * 4)
            memory.set(image, cost: cost, forKey: key)
        }
        return image
    }

    /// Starts loading photos a little ahead of the scroll, so they're ready
    /// when their card arrives. `pixels` is the same budget RemoteImage asks
    /// for, so the prefetched image is a cache hit rather than a duplicate.
    nonisolated func prefetch(_ urls: [URL], maxPixel: CGFloat) {
        let pixels = Int(maxPixel)
        for url in urls where cached(url, pixels: pixels) == nil {
            Task(priority: .utility) { _ = await image(for: url, pixels: pixels) }
        }
    }
}

/// How big a photo needs to be where it's shown.
enum PhotoSize {
    /// A card or thumbnail: Zillow's 768 px rendition, a quarter of the bytes.
    case card
    /// A detail screen: the full photo.
    case full

    var maxPixel: CGFloat { self == .card ? 900 : 1600 }

    /// Zillow serves the same photo at several sizes by suffix; anything else
    /// is used as is.
    func url(_ string: String) -> URL? {
        guard self == .card, string.contains("photos.zillowstatic.com") else { return URL(string: string) }
        return URL(string: string.replacingOccurrences(
            of: #"-[a-z_0-9]+\.(jpg|webp)$"#,
            with: "-cc_ft_768.jpg",
            options: .regularExpression
        ))
    }

    /// The long edge in pixels actually needed for a frame of `size` points at
    /// `scale`, rounded up to a small set of buckets so neighbours share one
    /// decode, and capped at this photo size's ceiling.
    static func pixelBudget(for size: CGSize, scale: CGFloat, cap: CGFloat) -> Int {
        guard size.width > 0, size.height > 0 else { return Int(cap) }
        let raw = max(size.width, size.height) * scale
        let bucket: CGFloat
        if raw <= 120 {
            bucket = 120
        } else if raw <= 240 {
            bucket = 240
        } else if raw <= 480 {
            bucket = 480
        } else if raw <= 900 {
            bucket = 900
        } else {
            bucket = 1600
        }
        return Int(min(cap, bucket))
    }
}

/// A photo that fills its frame, from the shared pipeline.
struct RemoteImage: View {
    let url: URL?
    var size: PhotoSize = .full
    /// Tried when `url` won't load: the original photo behind a smaller rendition.
    var fallback: URL?

    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.displayScale) private var displayScale
    @State private var loaded: Loaded?
    @State private var failed = false
    @State private var attempt = 0

    private struct Loaded {
        let url: URL
        let pixels: Int
        let image: PlatformImage
    }

    private struct LoadKey: Equatable {
        let url: URL?
        let pixels: Int
        let attempt: Int
    }

    /// A photo by its address, at the size the frame needs, falling back to
    /// the original if that rendition is missing.
    init(photo: String, size: PhotoSize = .full) {
        let original = URL(string: photo)
        url = size.url(photo)
        self.size = size
        fallback = original == url ? nil : original
    }

    private func current(pixels: Int) -> PlatformImage? {
        guard let url else { return nil }
        if let loaded, loaded.url == url, loaded.pixels == pixels { return loaded.image }
        return ImagePipeline.shared.cached(url, pixels: pixels)
    }

    var body: some View {
        GeometryReader { proxy in
            let pixels = PhotoSize.pixelBudget(for: proxy.size, scale: displayScale, cap: size.maxPixel)
            let image = current(pixels: pixels)
            ZStack {
                if let image {
                    image.swiftUIImage.resizable().scaledToFill()
                } else {
                    Theme.cardRaised
                    if failed {
                        Image(systemName: "photo").foregroundStyle(Theme.tertiaryText)
                    }
                }
            }
            .frame(width: proxy.size.width, height: proxy.size.height)
            .task(id: LoadKey(url: url, pixels: pixels, attempt: attempt)) {
                await load(pixels: pixels)
            }
        }
        // Coming back to the app (or back online) is the moment to try a photo
        // that never arrived again.
        .onChange(of: scenePhase) { _, phase in
            if phase == .active, loaded?.url != url { attempt += 1 }
        }
    }

    private func load(pixels: Int) async {
        guard let url else { return }
        failed = false
        // Held in the view's own state even on a cache hit. The memory cache
        // evicts under pressure and when the app goes to the background, and a
        // photo that lived only there went blank with nothing left to load it.
        if let hit = ImagePipeline.shared.cached(url, pixels: pixels) {
            loaded = Loaded(url: url, pixels: pixels, image: hit)
            return
        }
        for delay in [0.0, 1.0, 3.0] {
            if delay > 0 { try? await Task.sleep(for: .seconds(delay)) }
            if Task.isCancelled { return }
            for candidate in [url, fallback].compactMap({ $0 }) {
                if let image = await ImagePipeline.shared.image(for: candidate, pixels: pixels) {
                    loaded = Loaded(url: url, pixels: pixels, image: image)
                    return
                }
            }
        }
        failed = !Task.isCancelled
    }
}
