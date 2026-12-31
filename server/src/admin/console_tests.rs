//! Exercise the embedded console through the same listener as the shipped binary.
use super::{config, MODULES};
use std::net::SocketAddr;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

async fn request(addr: SocketAddr, path: &str, body: &str, cookie: &str) -> String {
    let mut conn = tokio::net::TcpStream::connect(addr).await.unwrap();
    let method = if body.is_empty() { "GET" } else { "POST" };
    let msg=format!("{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\nCookie: {cookie}\r\n\r\n{body}",body.len());
    conn.write_all(msg.as_bytes()).await.unwrap();
    let mut reply = String::new();
    conn.read_to_string(&mut reply).await.unwrap();
    reply
}

#[tokio::test]
async fn modules_are_public_but_private_routes_require_session() {
    let tmp = tempfile::tempdir().unwrap();
    let mut cfg = config::Config::edited(
        tmp.path().join("test.toml"),
        config::PathOrigin::Cli,
        r#"
[server]
bind="127.0.0.1:0"
[admin]
username="tester"
password="a synthetic password"
[[tokens]]
name="test"
value="synthetic-test-token-for-the-sync-api"
"#,
    )
    .unwrap();
    cfg.server.data_dir = tmp.path().to_owned();
    let bound = crate::bind(cfg).await.unwrap();
    let addr = bound.listener.local_addr().unwrap();
    let (tx, rx) = tokio::sync::oneshot::channel();
    let serve = tokio::spawn(bound.run(async {
        let _ = rx.await;
    }));
    let page = request(addr, "/admin/", "", "").await;
    assert!(page.contains(r#"<script type="module" src="/admin/app.js">"#));
    assert!(request(addr, "/admin", "", "")
        .await
        .starts_with("HTTP/1.1 307"));
    let missing = request(addr, "/admin/missing.js", "", "").await;
    assert!(
        missing.starts_with("HTTP/1.1 401") || missing.starts_with("HTTP/1.1 404"),
        "{missing}"
    );
    assert!(!missing.contains("text/javascript"));
    for &(url, source) in MODULES {
        let js = request(addr, url, "", "").await;
        assert!(js.starts_with("HTTP/1.1 200"), "{url}");
        assert!(js.contains("text/javascript; charset=utf-8"));
        assert!(js.contains("no-cache, must-revalidate"));
        assert!(js.ends_with(source));
        for line in source.lines().filter(|line| line.starts_with("import ")) {
            let module = line.split('"').nth(1).unwrap().strip_prefix("./").unwrap();
            assert!(
                MODULES
                    .iter()
                    .any(|(path, _)| path.strip_prefix("/admin/") == Some(module)),
                "unregistered module in {url}: {module}"
            );
        }
    }
    let private = "/admin/api/kbs";
    let denied = request(addr, private, "", "").await;
    assert!(denied.starts_with("HTTP/1.1 401"));
    let login = request(
        addr,
        "/admin/api/login",
        r#"{"username":"tester","password":"a synthetic password"}"#,
        "",
    )
    .await;
    let cookie = login
        .lines()
        .find_map(|line| line.strip_prefix("set-cookie: "))
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    assert!(request(addr, private, "", cookie)
        .await
        .starts_with("HTTP/1.1 200"));
    tx.send(()).unwrap();
    serve.await.unwrap().unwrap();
}
