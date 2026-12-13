import { AdminApp } from "./admin/AdminApp";
import { OrderPage } from "./shop/OrderPage";
import { ShopPage } from "./shop/ShopPage";

/** No router: the query string picks the screen. */
export function App() {
  const params = new URLSearchParams(window.location.search);
  const token = params.get("order");
  return (
    <>
      <header className="top">
        <a href="/">eSIM Hub</a>
      </header>
      <main>
        {token ? <OrderPage token={token} /> : params.has("admin") ? <AdminApp /> : <ShopPage />}
      </main>
    </>
  );
}
