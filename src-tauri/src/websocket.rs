use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::{Error, handshake::client::Request};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

pub(crate) type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub(crate) async fn connect(request: Request) -> Result<Socket, Error> {
    if request.uri().scheme_str() == Some("wss")
        && rustls::crypto::CryptoProvider::get_default().is_none()
    {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    tokio_tungstenite::connect_async(request)
        .await
        .map(|(stream, _)| stream)
}

#[cfg(test)]
mod tests {
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    #[tokio::test]
    async fn secure_handshake_without_updater_returns_an_error_when_peer_closes() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("wss://{}/", listener.local_addr().unwrap());
        let peer = tokio::spawn(async move {
            drop(listener.accept().await.unwrap());
        });
        let result = super::connect(url.into_client_request().unwrap()).await;
        peer.await.unwrap();
        assert!(result.is_err());
        assert!(rustls::crypto::CryptoProvider::get_default().is_some());
    }
}
