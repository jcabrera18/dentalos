import Script from 'next/script'

// Google Ads solo en páginas de marketing (landing y registro). Antes se cargaba en el
// layout raíz → corría también dentro de la app y enviaba a Google las URLs internas,
// con IDs de pacientes (pentest VOS-07). NO incluir en el login ni en rutas de (app).
export function GoogleAdsTag() {
  return (
    <>
      <Script src="https://www.googletagmanager.com/gtag/js?id=AW-18082738848" strategy="afterInteractive" />
      <Script
        id="google-ads-config"
        strategy="afterInteractive"
        dangerouslySetInnerHTML={{
          __html: `
            window.dataLayer = window.dataLayer || [];
            function gtag(){dataLayer.push(arguments);}
            gtag('js', new Date());
            gtag('config', 'AW-18082738848');
          `,
        }}
      />
    </>
  )
}
