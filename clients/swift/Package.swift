// swift-tools-version:5.10
import PackageDescription

let package = Package(
    name: "Bauta",
    platforms: [.iOS(.v15), .macOS(.v12), .tvOS(.v15), .watchOS(.v8)],
    products: [
        .library(name: "Bauta", targets: ["Bauta"]),
    ],
    targets: [
        .target(name: "Bauta", swiftSettings: [.enableExperimentalFeature("StrictConcurrency")]),
        .testTarget(name: "BautaTests", dependencies: ["Bauta"]),
    ]
)
