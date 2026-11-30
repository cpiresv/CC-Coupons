import Foundation
import ImageIO
import Vision

func closePoint(_ image: CGImage) throws -> [Int]? {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: image).perform([request])
    let points = (request.results ?? []).compactMap { observation -> CGPoint? in
        guard let text = observation.topCandidates(1).first,
              text.confidence >= 0.9, text.string == "X Natal Cartão Continente" else { return nil }
        let box = observation.boundingBox
        guard box.minX > 0, box.minX < 0.08, box.midY > 0.85, box.midY < 0.97 else { return nil }
        // Vision groups the square X with the title. The line starts at the icon.
        return CGPoint(x: box.minX * CGFloat(image.width) + box.height * CGFloat(image.height) / 2,
                       y: (1 - box.midY) * CGFloat(image.height))
    }
    guard points.count == 1, let point = points.first else { return nil }
    return [Int(point.x.rounded()), Int(point.y.rounded())]
}

let args = CommandLine.arguments
guard args.count == 2,
      let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: args[1]) as CFURL, nil),
      let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { exit(1) }
let result = try JSONEncoder().encode(closePoint(image))
print(String(decoding: result, as: UTF8.self))
