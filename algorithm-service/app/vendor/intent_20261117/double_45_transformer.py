"""Test-only evaluation of the historical double-USV, five-class checkpoint.

Dependencies: pip install torch numpy pandas
Usage: python double_45_transformer.py
The complete CSV contains 45 sessions. Only the original five test sessions
are evaluated. The historical split contains 35 training, 5 validation and
5 test sessions. Session predictions average window softmax probabilities.
"""
import argparse
import json
from pathlib import Path


from dataclasses import asdict, dataclass

SINGLE_CLASSES = ('evasion', 'strike', 'surveillance', 'tracking')
DOUBLE_CLASSES = ('assembly', *SINGLE_CLASSES)
CLASSES = {1: SINGLE_CLASSES, 2: DOUBLE_CLASSES}


@dataclass
class Config:
    seed: int = 42
    window_length: int = 32
    stride: int = 5
    d_model: int = 32
    nhead: int = 4
    layers: int = 1
    feedforward: int = 64
    dropout: float = 0.2
    hidden: int = 64
    top_k: int = 1
    min_ball_size: int = 10
    quality_threshold: float = 0.55
    batch_size: int = 64
    learning_rate: float = 0.001
    weight_decay: float = 0.0001
    max_epochs: int = 100
    patience: int = 15

    def to_dict(self):
        return asdict(self)


FORMATION = (
    'has_reference_target', 'pair_distance', 'pair_distance_rate',
    'heading_alignment', 'speed_uniformity', 'centroid_velocity',
    'radial_velocity_mean', 'radial_velocity_std', 'tangential_velocity_mean',
    'heading_to_centroid_alignment', 'formation_rigidity',
    'heading_alignment_rate', 'formation_rigidity_rate', 'centroid_acceleration',
    'radial_velocity_trend', 'heading_to_target_alignment', 'mean_dist_to_target',
    'angular_coverage_of_target', 'centroid_det_direction_cos',
    'max_heading_to_det_cos', 'dist_to_det_rate', 'min_dist_to_det_variation',
    'angular_sweep', 'delta_x', 'delta_y', 'centroid_heading_sin',
    'centroid_heading_cos', 'spatial_major_axis_heading_sin',
    'spatial_major_axis_heading_cos',
)
INDIVIDUAL = tuple(name for i in range(2) for name in (
    f'enemy_{i}_speed', f'enemy_{i}_acceleration', f'enemy_{i}_yaw_rate',
    f'enemy_{i}_to_own_0_distance', f'enemy_{i}_to_own_0_closing_speed',
    f'enemy_{i}_to_own_0_heading_to_target_cos',
    f'enemy_{i}_to_own_0_relative_heading_cos',
    f'enemy_{i}_to_own_0_lateral_relative_speed',
))


"""Independent numerical reproduction of the established 45-D pair features.

The historical first-frame and stationary-heading conventions are intentional
here: this module is a controlled baseline, not the shared model's revised
feature definition. No previous project modules are imported.
"""
import numpy as np
import pandas as pd



DOUBLE_FEATURES = (*FORMATION, *INDIVIDUAL)
TARGET_NAMES = (
    'heading_to_target_alignment','mean_dist_to_target','angular_coverage_of_target',
    'centroid_det_direction_cos','max_heading_to_det_cos','dist_to_det_rate',
    'min_dist_to_det_variation','angular_sweep',
    *(name for name in INDIVIDUAL if '_to_own_' in name),
)


def back(a,t):
    output=np.zeros_like(a,dtype=np.float64)
    dt=np.diff(t)
    if (dt<=0).any() or not np.isfinite(t).all():
        raise ValueError('Invalid timestamps')
    if a.ndim==1:
        output[1:]=np.diff(a)/dt
    else:
        output[1:]=np.diff(a,axis=0)/dt[:,None]
    return output


def unit(a):
    n=np.linalg.norm(a,axis=-1,keepdims=True)
    return np.divide(a,n,out=np.zeros_like(a),where=n>1e-8)


def motion(p,t):
    velocity=np.stack([back(p[:,i,:],t) for i in range(p.shape[1])],axis=1)
    speed=np.linalg.norm(velocity,axis=2)
    heading=np.arctan2(velocity[:,:,1],velocity[:,:,0])
    for i in range(p.shape[1]):
        for j in range(len(t)):
            if speed[j,i]<=1e-8:
                heading[j,i]=heading[j-1,i] if j else 0.
    yaw=np.zeros_like(heading)
    yaw[1:]=((np.diff(heading,axis=0)+np.pi)%(2*np.pi)-np.pi)/np.diff(t)[:,None]
    acceleration=np.stack([back(speed[:,i],t) for i in range(p.shape[1])],axis=1)
    return velocity,speed,heading,yaw,acceleration


def extract_pair(rows):
    slots=sorted(rows.usv_id.unique())
    if len(slots)!=2:
        raise ValueError('Pair reproduction requires two synchronized enemies')
    ordered=[rows[rows.usv_id==slot].sort_values(['frame_index','timestamp']) for slot in slots]
    t=ordered[0].timestamp.to_numpy(dtype=np.float64)
    p=np.stack([r[['pos_x','pos_y']].to_numpy(dtype=np.float64) for r in ordered],axis=1)
    ref=ordered[0][['target_0_pos_x','target_0_pos_y']].to_numpy(dtype=np.float64)[:,None,:]
    flags=ordered[0].has_reference_target.to_numpy(dtype=np.int64)
    if not np.isfinite(p).all() or not np.isfinite(ref).all():
        raise ValueError('Historical pair features require finite aligned positions')
    v,speed,heading,yaw,acceleration=motion(p,t)
    rv,rs,_,_,_=motion(ref,t)
    center=p.mean(axis=1)
    delta=center-center[:1]
    cv=back(center,t)
    cs=np.linalg.norm(cv,axis=1)
    ch=np.arctan2(cv[:,1],cv[:,0])
    for j in range(len(t)):
        if cs[j]<=1e-8:
            ch[j]=ch[j-1] if j else 0.
    separation=np.linalg.norm(p[:,0]-p[:,1],axis=1)
    rate=back(separation,t)
    local=p-center[:,None,:]
    lv=v-cv[:,None,:]
    radius=np.linalg.norm(local,axis=2)
    radial=np.sum(lv*unit(local),axis=2)
    tangential=(local[:,:,0]*lv[:,:,1]-local[:,:,1]*lv[:,:,0])/np.maximum(radius,1e-8)
    alignment=np.sqrt(np.cos(heading).mean(axis=1)**2+np.sin(heading).mean(axis=1)**2)
    rigidity=1/(1+np.mean(np.abs(rate[:,None]),axis=1))
    axes=[]
    for point in local:
        values,vectors=np.linalg.eigh(point.T@point/2)
        major=vectors[:,int(np.argmax(values))]
        axes.append(np.arctan2(major[1],major[0]))
    axes=np.asarray(axes)
    member_relative=ref[:,None,:,:]-p[:,:,None,:]
    member_distance=np.linalg.norm(member_relative,axis=3)
    heading_cos=np.sum(unit(v)[:,:,None,:]*unit(member_relative),axis=3)
    center_relative=ref-center[:,None,:]
    center_distance=np.linalg.norm(center_relative,axis=2)
    center_cos=np.sum(unit(cv)[:,None,:]*unit(center_relative),axis=2)
    nearest=center_distance.argmin(axis=1)
    cd=center_distance.min(axis=1)
    bearings=np.arctan2(center[:,None,1]-ref[:,:,1],center[:,None,0]-ref[:,:,0])
    sweep=np.zeros(len(t))
    sweep[1:]=np.mean(np.abs((np.diff(bearings,axis=0)+np.pi)%(2*np.pi)-np.pi),axis=1)
    around=p-ref[:,0,None,:]
    angles=np.mod(np.arctan2(around[:,:,1],around[:,:,0]),2*np.pi)
    angles=np.sort(angles,axis=1)
    wrapped=np.concatenate([angles,angles[:,:1]+2*np.pi],axis=1)
    coverage=(2*np.pi-np.diff(wrapped,axis=1).max(axis=1))/(2*np.pi)*360.
    fields=dict(
        has_reference_target=flags.astype(float),pair_distance=separation,pair_distance_rate=rate,
        heading_alignment=alignment,
        speed_uniformity=1/(1+speed.std(axis=1)/np.maximum(speed.mean(axis=1),1e-8)),
        centroid_velocity=cs,radial_velocity_mean=radial.mean(axis=1),radial_velocity_std=radial.std(axis=1),
        tangential_velocity_mean=tangential.mean(axis=1),
        heading_to_centroid_alignment=np.sum(unit(center[:,None,:]-p)*unit(v),axis=2).mean(axis=1),
        formation_rigidity=rigidity,heading_alignment_rate=back(alignment,t),
        formation_rigidity_rate=back(rigidity,t),centroid_acceleration=back(cs,t),
        radial_velocity_trend=back(radial.mean(axis=1),t),
        heading_to_target_alignment=heading_cos.max(axis=2).mean(axis=1),
        mean_dist_to_target=member_distance.mean(axis=(1,2)),angular_coverage_of_target=coverage,
        centroid_det_direction_cos=center_cos[np.arange(len(t)),nearest],
        max_heading_to_det_cos=heading_cos.max(axis=(1,2)),dist_to_det_rate=back(cd,t),
        min_dist_to_det_variation=pd.Series(cd).rolling(5,min_periods=2).std(ddof=0).fillna(0).to_numpy(),
        angular_sweep=sweep,delta_x=delta[:,0],delta_y=delta[:,1],
        centroid_heading_sin=np.sin(ch),centroid_heading_cos=np.cos(ch),
        spatial_major_axis_heading_sin=np.sin(2*axes),spatial_major_axis_heading_cos=np.cos(2*axes),
    )
    for i in range(2):
        relative=ref[:,0]-p[:,i]
        distance=np.linalg.norm(relative,axis=1)
        los=relative/np.maximum(distance,1e-8)[:,None]
        relative_v=rv[:,0]-v[:,i]
        prefix=f'enemy_{i}'
        fields.update({
            f'{prefix}_speed':speed[:,i],f'{prefix}_acceleration':acceleration[:,i],f'{prefix}_yaw_rate':yaw[:,i],
            f'{prefix}_to_own_0_distance':distance,
            f'{prefix}_to_own_0_closing_speed':-np.sum(relative_v*los,axis=1),
            f'{prefix}_to_own_0_heading_to_target_cos':np.sum(unit(v[:,i])*los,axis=1),
            f'{prefix}_to_own_0_relative_heading_cos':np.sum(unit(v[:,i])*unit(rv[:,0]),axis=1),
            f'{prefix}_to_own_0_lateral_relative_speed':los[:,0]*relative_v[:,1]-los[:,1]*relative_v[:,0],
        })
    for name in TARGET_NAMES:
        fields[name]=fields[name].copy()
        fields[name][flags==0]=np.nan
    return np.column_stack([fields[name] for name in DOUBLE_FEATURES])


class PairScaler:
    def __init__(self,means=None,scales=None,counts=None):
        self.means=[] if means is None else means
        self.scales=[] if scales is None else scales
        self.counts=[] if counts is None else counts

    def fit(self,arrays):
        x=np.concatenate(arrays)
        self.means,self.scales,self.counts=[],[],[]
        for i,name in enumerate(DOUBLE_FEATURES):
            values=x[np.isfinite(x[:,i]),i]
            if not len(values):
                raise ValueError(f'No finite training values: {name}')
            mean=float(values.mean())
            sd=float(values.std(ddof=0))
            self.means.append(0. if name=='has_reference_target' else mean)
            self.scales.append(1. if name=='has_reference_target' or sd<=1e-12 else sd)
            self.counts.append(len(values))
        return self

    def transform(self,x):
        result=(x-np.asarray(self.means))/np.asarray(self.scales)
        result=np.where(np.isfinite(x),result,0).astype(np.float32)
        if not np.isfinite(result).all():
            raise ValueError('Nonfinite pair inputs')
        return result

    def to_dict(self):
        return dict(means=self.means,scales=self.scales,counts=self.counts)


"""Standalone residual classifier; exact pair-baseline operation ordering."""
import math

import torch
from torch import nn


class PositionEncoding(nn.Module):
    def __init__(self,d_model,max_length=512):
        super().__init__()
        pe=torch.zeros(max_length,d_model)
        positions=torch.arange(max_length,dtype=torch.float32).unsqueeze(1)
        rates=torch.exp(torch.arange(0,d_model,2).float()*(-math.log(10000.)/d_model))
        pe[:,0::2]=torch.sin(positions*rates)
        pe[:,1::2]=torch.cos(positions*rates)
        self.register_buffer('pe',pe.unsqueeze(0),persistent=False)

    def forward(self,x):
        return x+self.pe[:,:x.size(1)]


class IndependentModel(nn.Module):
    def __init__(self,config,input_dim,num_classes,centers):
        super().__init__()
        self.input_projection=nn.Linear(input_dim,config.d_model)
        self.position=PositionEncoding(config.d_model,max(512,config.window_length))
        layer=nn.TransformerEncoderLayer(d_model=config.d_model,nhead=config.nhead,
                                         dim_feedforward=config.feedforward,dropout=config.dropout,
                                         batch_first=True,activation='relu',norm_first=False)
        self.temporal_encoder=nn.TransformerEncoder(layer,num_layers=config.layers)
        self.ball_value_projection=nn.Linear(input_dim,config.d_model)
        self.temporal_norm=nn.LayerNorm(config.d_model)
        self.ball_feature_norm=nn.LayerNorm(config.d_model)
        self.ball_residual_projection=nn.Linear(config.d_model,config.d_model)
        self.residual_dropout=nn.Dropout(config.dropout)
        self.residual_norm=nn.LayerNorm(config.d_model)
        self.classifier=nn.Sequential(nn.Linear(config.d_model,config.hidden),nn.ReLU(),
                                      nn.Dropout(config.dropout),nn.Linear(config.hidden,num_classes))
        centers=torch.as_tensor(centers,dtype=torch.float32)
        self.register_buffer('ball_centers',centers)
        self.register_buffer('_center_norms',centers.square().sum(-1),persistent=False)
        self.register_buffer('_center_transpose',centers.T.contiguous(),persistent=False)
        self.top_k=config.top_k
        if not 1<=self.top_k<=len(centers):
            raise ValueError('Invalid top-k')
        self._cached_values=None

    def train(self,mode=True):
        self._cached_values=None
        return super().train(mode)

    @staticmethod
    def pool(x,mask):
        if mask is None:
            return x.mean(dim=1)
        weights=mask.unsqueeze(-1).to(x.dtype)
        return (x*weights).sum(dim=1)/weights.sum(dim=1).clamp_min(1.)

    def forward(self,x,mask,mode=None):
        if mask is not None and bool(mask.all()):
            mask=None
        encoded=self.temporal_encoder(self.position(self.input_projection(x)),
                                      src_key_padding_mask=None if mask is None else ~mask)
        d=(x.square().sum(-1,keepdim=True)+self._center_norms-2*(x@self._center_transpose)).clamp_min_(0.)
        selected_distances,indices=torch.topk(d,k=self.top_k,dim=-1,largest=False)
        weights=torch.softmax(-selected_distances.sqrt_(),dim=-1)
        if not self.training and not torch.is_grad_enabled():
            if self._cached_values is None:
                self._cached_values=self.ball_value_projection(self.ball_centers)
            matched=(weights.unsqueeze(-1)*self._cached_values[indices]).sum(dim=-2)
        else:
            matched_center=(weights.unsqueeze(-1)*self.ball_centers[indices]).sum(dim=-2)
            matched=self.ball_value_projection(matched_center)
        temporal=self.temporal_norm(self.pool(encoded,mask))
        granular=self.ball_feature_norm(self.pool(matched,mask))
        combined=self.residual_norm(temporal+self.residual_dropout(self.ball_residual_projection(granular)))
        return self.classifier(combined)




ORIGINAL_SPLIT = {'train': ['cd3e6c52-5114-4198-b416-702ad1fe023a', '2335fa4a-af86-4030-911f-2643e1e2a27c', '774f592d-d742-4bab-b8e7-ceddcaa0e5b9', 'c5062970-e1f8-4d01-b8be-d4e25d2fcb1c', '22f6ed96-725c-427b-8140-21c173410ad7', '7ce68384-1dd4-4f02-a511-f35b4eb8d6ab', 'f617af20-5a4d-4197-af34-d1fa93090e9b', '3ba49e4b-3abf-4930-baff-b16304cd7bd3', '60d949ca-38d9-478e-a0f4-a8e0864ab04d', '00a61f95-6619-4982-bd3c-3d7631db6858', '2e75e8b8-3a60-4d98-bf73-b437886bbb3d', 'fb0ff6e8-3311-4ca5-99fc-a1e1726d2953', 'ac4cebe5-034f-47d4-98ca-71356045221d', 'ada5a87b-2736-45cc-aec0-e7aa4d3e63b6', '69c798f7-42fd-46c5-9f97-e18795e6d71c', '562610e9-006e-4381-a06a-eba3aae30ebf', '57e9649d-a879-4e43-92e6-567b90bae6ce', '83a9ce5a-e397-40be-bd32-d9bb9ae86d47', '0f111442-f9f7-46cf-a838-2498a88581c0', 'bf418051-3b5e-4bc8-844a-9ff5ff35283b', '88206372-14be-46ce-a199-00822e62b254', '33a71035-89f7-4b64-8146-527a00e77111', 'ae313303-6bf7-492f-9ffc-2f7b96ee2b6f', '9688e635-a2eb-4319-9478-82e3056540ed', '1bb2c82e-40e2-4dcb-a4a5-3ee242a8ee41', 'd3340b83-79c3-41c0-8915-62a8f59d8fe2', '59fc8939-08aa-4098-8626-c467d8c456db', '3c7d838d-2cf5-415f-afa8-264c04fa2213', 'b7b80d93-f668-4d5f-9757-23d0de420696', 'accb80e0-a880-4f72-b355-243acb24891e', '19e56417-35bd-4f76-9e20-36f9d087e8d3', '664219e7-bb28-41ac-86b2-4a3175b0940e', 'dcda531e-a967-404b-9efa-ecdfc70bfb90', '14d23fac-5af3-427b-b0a5-109fa82d4d1e', 'd273c717-69e2-4c91-99ac-ee9d099ddd64'], 'validation': ['1df2ee52-8487-4971-a945-5f9e56d2de2d', 'f86e97df-ade4-4e8d-9828-a81de3bbe20e', '0d85df04-28bd-4fd9-acfb-b39036e085da', 'e5ea2474-8aac-4522-b284-edbe8434f416', '49da40b6-4c9e-4d38-ad81-54000174d12c'], 'test': ['5dccbc87-367f-45c1-b84f-b4ec828667a1', 'cf20de3b-2c8f-4399-b4ed-c91f533b3f9d', 'b21dfd21-cd7b-4ef2-926a-51b2bcb0e397', 'b4eb3339-4aa6-4a1f-b548-536ec3798280', '4ace90d4-3dfb-4da6-b822-a4257227977b']}

@torch.inference_mode()
def predict(csv_path, checkpoint_path, device="cpu"):
    """Evaluate the original held-out sessions using averaged window probabilities."""
    checkpoint = torch.load(checkpoint_path, map_location="cpu", weights_only=True)
    if checkpoint["mode"] != 2 or checkpoint["feature_names"] != list(DOUBLE_FEATURES):
        raise ValueError("Expected a double-USV 45-feature checkpoint")
    classes = checkpoint["class_names"]
    config = Config(**checkpoint["config"])
    scaler = PairScaler(**checkpoint["scaler"])
    model = IndependentModel(config, 45, len(classes), checkpoint["state_dict"]["ball_centers"])
    model.load_state_dict(checkpoint["state_dict"], strict=True)
    model.to(device).eval()
    data = pd.read_csv(csv_path, dtype={"session_id": str, "usv_id": str})
    missing = set(ORIGINAL_SPLIT["test"]) - set(data.session_id)
    if missing:
        raise ValueError(f"Missing original test sessions: {sorted(missing)}")
    if "intent_label" not in data or data.intent_label.isna().any():
        raise ValueError("Evaluation requires intent_label for every row")
    results = []
    window_correct = window_count = 0
    for session_id, rows in data.groupby("session_id", sort=True):
        if session_id not in ORIGINAL_SPLIT["test"]:
            continue
        boats = [r.sort_values(["frame_index", "timestamp"]) for _, r in rows.groupby("usv_id")]
        if len(boats) != 2 or not np.array_equal(boats[0].timestamp, boats[1].timestamp):
            raise ValueError(f"{session_id}: The two USVs must have synchronized timestamps")
        if not np.array_equal(boats[0].frame_index, boats[1].frame_index):
            raise ValueError(f"{session_id}: The two USVs must have synchronized frame indices")
        raw = extract_pair(rows)
        if not set(raw[:, 0].astype(int)).issubset(checkpoint["reference_states"]):
            raise ValueError("Reference state was absent during training")
        features = scaler.transform(raw)
        windows, masks = [], []
        for start in range(0, max(1, len(features) - config.window_length + 1), config.stride):
            part = features[start:start + config.window_length]
            x = np.zeros((config.window_length, 45), dtype=np.float32)
            mask = np.zeros(config.window_length, dtype=bool)
            x[-len(part):] = part
            mask[-len(part):] = True
            windows.append(x)
            masks.append(mask)
        probabilities = []
        for start in range(0, len(windows), config.batch_size):
            x = torch.from_numpy(np.stack(windows[start:start + config.batch_size])).to(device)
            mask = torch.from_numpy(np.stack(masks[start:start + config.batch_size])).to(device)
            probabilities.append(model(x, mask).softmax(-1).cpu().numpy())
        probabilities = np.concatenate(probabilities)
        mean_probability = probabilities.mean(axis=0)
        label = None
        if "intent_label" in rows and rows.intent_label.notna().any():
            labels = rows.intent_label.dropna().unique()
            if len(labels) != 1 or labels[0] not in classes:
                raise ValueError(f"{session_id}: Inconsistent or unsupported class labels")
            label = labels[0]
            window_correct += int((probabilities.argmax(axis=1) == classes.index(label)).sum())
            window_count += len(probabilities)
        results.append(dict(session_id=session_id, true=label,
                            predicted=classes[int(mean_probability.argmax())],
                            window_count=len(windows),
                            probabilities=dict(zip(classes, mean_probability.astype(float).tolist()))))
    if not results:
        raise ValueError("No test sessions found")
    labeled = [r for r in results if r["true"] is not None]
    return dict(predictions=results,
                window_accuracy=window_correct / window_count if window_count else None,
                session_accuracy=sum(r["true"] == r["predicted"] for r in labeled) / len(labeled) if labeled else None,
                evaluation_scope="original_test")


def main():
    directory = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description="Test the historical double-USV five-class granular Transformer")
    parser.add_argument("--data", type=Path, default=directory / "double_45_146frames.csv")
    parser.add_argument("--weights", type=Path, default=directory / "double_45_best_model.pt")
    parser.add_argument("--device", default="cpu")
    parser.add_argument("--output", type=Path, help="Optional output JSON path")
    args = parser.parse_args()
    torch.set_num_threads(1)
    result = predict(args.data, args.weights, args.device)
    text = json.dumps(result, ensure_ascii=False, indent=2)
    if args.output:
        args.output.write_text(text, encoding="utf-8")
    print(text)


if __name__ == "__main__":
    main()
