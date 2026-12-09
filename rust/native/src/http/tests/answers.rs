//! How a response's body reaches the core: answers one read at a time, their end, and the bodies refused.

use super::*;

#[test]
fn answers_are_handed_over_one_read_at_a_time_then_the_end_and_none_once_reads_stop() {
    let body = [frame(b"{\"a\":1}"), frame(b"{\"b\":2}")].concat();
    let (got, _) = fetched(framed(&body));
    assert_eq!(
        got.0,
        [
            Got::Answer(200, r#"{"a":1}"#.to_owned()),
            Got::Answer(200, r#"{"b":2}"#.to_owned()),
            Got::Ended
        ]
    );
    assert!(got.1.is_ok());
    let ((got, result), _) = served(
        |_| agent(),
        "127.0.0.1:0",
        0,
        move |stream| stream.write_all(&framed(&body)).unwrap(),
    );
    assert_eq!(got, [Got::Answer(200, r#"{"a":1}"#.to_owned())]);
    assert!(result.is_ok());
}

#[test]
fn an_answer_above_the_largest_chunk_reads_completely() {
    // The largest chunk is about 15 MB.
    let text = "x".repeat(16 << 20);
    let ((got, _), _) = fetched(framed(&frame(text.as_bytes())));
    assert_eq!(got, [Got::Answer(200, text), Got::Ended]);
}

#[test]
fn a_body_cut_inside_a_frame_or_a_frame_holding_more_than_its_member_fails() {
    let whole = frame(b"{}");
    for cut in [2, 4, whole.len() - 1] {
        let ((got, result), _) = fetched(framed(&whole[..cut]));
        assert!(got.is_empty(), "{got:?}");
        assert_eq!(result.unwrap_err().to_string(), "io: pull answer ended inside a frame");
    }
    let mut padded = frame(b"{}");
    padded.push(0);
    let length = u32::try_from(padded.len() - 4).unwrap().to_be_bytes();
    padded[..4].copy_from_slice(&length);
    let ((_, result), _) = fetched(framed(&padded));
    assert_eq!(
        result.unwrap_err().to_string(),
        "io: pull answer frame holds more than its gzip member"
    );
}

#[test]
fn a_frame_longer_than_the_byte_limit_fails_before_it_is_read() {
    let ((got, result), _) = fetched(framed(&(u32::try_from(BODY_BYTES).unwrap() + 1).to_be_bytes()));
    assert!(got.is_empty(), "{got:?}");
    assert_eq!(
        result.unwrap_err().to_string(),
        format!("io: pull answer frame of {} bytes exceeds {BODY_BYTES}", BODY_BYTES + 1)
    );
}

#[test]
fn a_frame_decompressing_past_the_byte_limit_fails_to_prevent_oom_and_one_of_exactly_the_limit_reads_completely() {
    let size = usize::try_from(BODY_BYTES).unwrap();
    let ((_, result), _) = fetched(framed(&frame(&vec![b'x'; size + 1])));
    assert_eq!(
        result.unwrap_err().to_string(),
        format!("io: pull answer frame holds more than {BODY_BYTES} bytes of text")
    );
    let ((got, _), _) = fetched(framed(&frame(&vec![b'x'; size])));
    assert!(matches!(&got[..], [Got::Answer(200, text), Got::Ended] if text.len() == size));
}

#[test]
fn a_body_that_is_not_frames_is_handed_over_whole_decompressed_when_gzip_encoded_a_successful_one_as_its_only_answer() {
    let html = "<!DOCTYPE html><html></html>";
    let ((got, _), _) = fetched(
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\n\r\n{html}",
            html.len()
        )
        .into_bytes(),
    );
    assert_eq!(got, [Got::Answer(200, html.to_owned()), Got::Ended]);
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
    encoder.write_all(b"{\"changes\":[]}").unwrap();
    let compressed = encoder.finish().unwrap();
    let mut response = format!(
        "HTTP/1.1 412 Precondition Failed\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\n\r\n",
        compressed.len()
    )
    .into_bytes();
    response.extend(compressed);
    let ((got, _), head) = fetched(response);
    assert!(head.contains("accept-encoding: gzip"), "{head}");
    assert_eq!(got, [Got::Answer(412, r#"{"changes":[]}"#.to_owned())]);
}

#[test]
fn a_failed_status_body_decompressing_past_the_byte_limit_fails_to_prevent_oom() {
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
    encoder.write_all(&vec![b'x'; usize::try_from(BODY_BYTES).unwrap() + 1]).unwrap();
    let compressed = encoder.finish().unwrap();
    let mut response = format!(
        "HTTP/1.1 500 Internal Server Error\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\n\r\n",
        compressed.len()
    )
    .into_bytes();
    response.extend(compressed);
    let ((_, result), _) = fetched(response);
    assert!(matches!(result, Err(ureq::Error::BodyExceedsLimit(BODY_BYTES))), "{result:?}");
}
