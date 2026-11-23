// swift-tools-version:5.10
import PackageDescription

let package = Package(
    name: "Stopalava",
    platforms: [.iOS(.v15), .macOS(.v12), .tvOS(.v15), .watchOS(.v8)],
    products: [
        .library(name: "Stopalava", targets: ["Stopalava"]),
    ],
    targets: [
        .target(name: "Stopalava", swiftSettings: [.enableExperimentalFeature("StrictConcurrency")]),
        .testTarget(name: "StopalavaTests", dependencies: ["Stopalava"]),
    ]
)
