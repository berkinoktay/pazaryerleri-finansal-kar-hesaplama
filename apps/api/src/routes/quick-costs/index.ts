import { createSubApp } from '../../lib/create-hono-app';

import clearRoute from './clear.route';
import setRoute from './set.route';

const app = createSubApp<{ Variables: { userId: string } }>();

app.route('/', setRoute);
app.route('/', clearRoute);

export default app;
