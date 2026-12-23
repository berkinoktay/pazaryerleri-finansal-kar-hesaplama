import { createSubApp } from '../../lib/create-hono-app';

import costProfileQuantityRoute from './cost-profile-quantity.route';
import variantCostProfilesRoute from './cost-profiles.route';

const app = createSubApp<{ Variables: { userId: string } }>();

app.route('/', variantCostProfilesRoute);
app.route('/', costProfileQuantityRoute);

export default app;
