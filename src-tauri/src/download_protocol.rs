#[derive(Debug, PartialEq, Eq)]
pub enum ResumeAction {
    Append,
    Restart,
    PreserveAndRetry,
    ValidateLocal,
    Reject,
}

pub fn response_action(
    status: u16,
    checkpoint: u64,
    range: Option<&str>,
    expected: u64,
    content_length: Option<u64>,
) -> ResumeAction {
    match status {
        200 => ResumeAction::Restart,
        416 if checkpoint > 0 => ResumeAction::ValidateLocal,
        206 => {
            let parsed = range.and_then(|raw| {
                let (segment, total) = raw.trim().strip_prefix("bytes ")?.split_once('/')?;
                let (start, end) = segment.split_once('-')?;
                Some((
                    start.parse::<u64>().ok()?,
                    end.parse::<u64>().ok()?,
                    total.parse::<u64>().ok()?,
                ))
            });
            if parsed.is_some_and(|(start, end, total)| {
                start == checkpoint
                    && start <= end
                    && end < total
                    && total == expected
                    && content_length.is_none_or(|len| len == end - start + 1)
            }) {
                if checkpoint > 0 {
                    ResumeAction::Append
                } else {
                    ResumeAction::Restart
                }
            } else {
                ResumeAction::PreserveAndRetry
            }
        }
        _ => ResumeAction::Reject,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn response_boundaries_are_verified_with_real_http_headers() {
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::TcpListener,
        };
        for (status, range, length, expected) in [
            (206, "bytes 5-9/10", 5, ResumeAction::Append),
            (200, "", 10, ResumeAction::Restart),
            (206, "bytes 0-4/10", 5, ResumeAction::PreserveAndRetry),
            (206, "bytes 5-10/10", 6, ResumeAction::PreserveAndRetry),
            (206, "bytes 5-9/11", 5, ResumeAction::PreserveAndRetry),
            (206, "bytes 5-9/10", 4, ResumeAction::PreserveAndRetry),
            (416, "bytes */10", 0, ResumeAction::ValidateLocal),
            (500, "", 0, ResumeAction::Reject),
        ] {
            let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = server.local_addr().unwrap();
            let task = tokio::spawn(async move {
                let (mut socket, _) = server.accept().await.unwrap();
                let mut buffer = [0; 4096];
                let _ = socket.read(&mut buffer).await;
                let header=format!("HTTP/1.1 {status} fixture\r\nContent-Range: {range}\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{}","x".repeat(length));
                socket.write_all(header.as_bytes()).await.unwrap();
            });
            let response = reqwest::Client::builder()
                .no_proxy()
                .build()
                .unwrap()
                .get(format!("http://{address}"))
                .header("Range", "bytes=5-")
                .send()
                .await
                .unwrap();
            assert_eq!(
                response_action(
                    response.status().as_u16(),
                    5,
                    response
                        .headers()
                        .get("Content-Range")
                        .and_then(|v| v.to_str().ok()),
                    10,
                    response.content_length()
                ),
                expected
            );
            task.await.unwrap();
        }
    }
}
