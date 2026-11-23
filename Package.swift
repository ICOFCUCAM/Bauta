// swift-tools-version:5.10
// Lets Swift Package Manager install the Swift client straight from this repository:
//   .package(url: "https://github.com/ICOFCUCAM/stopalava", branch: "main")
// The client itself lives in clients/swift (with its own Package.swift for development and tests).
import PackageDescription

let package = Package(
    name: "Stopalava",
    platforms: [.iOS(.v15), .macOS(.v12), .tvOS(.v15), .watchOS(.v8)],
    products: [
        .library(name: "Stopalava", targets: ["Stopalava"]),
    ],
    targets: [
        .target(name: "Stopalava", path: "clients/swift/Sources/Stopalava"),
    ]
)
