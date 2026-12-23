import { redirect } from 'next/navigation';

/**
 * Serves links saved before the cost profiles moved into the products page:
 * /costs and /costs/<id>, with any query string, open the products page.
 */
export default function CostsRedirectPage(): never {
  redirect('/products');
}
